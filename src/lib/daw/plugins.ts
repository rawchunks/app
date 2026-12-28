/**
 * Dedicated OffscreenCanvas UI Worker & Sandboxed Webview Bridge (`plugins.ts`)
 * - Renders live 60 Hz Canvas2D/OffscreenCanvas visualizers for all 23 studio plugins
 * - Reads live CSS design tokens via `theme.ts` (`TokenPalette`) with zero hardcoded color literals
 * - Provides opt-in `<iframe sandbox="allow-scripts">` plugin view bridge (strictly NO `allow-same-origin`)
 */

import {
  colorAlpha,
  readPluginPalette,
  type TokenPalette,
} from '@/components/daw/theme';

export type PluginUiKind =
  | 'amp'
  | 'denoise'
  | 'sculptor'
  | 'deess'
  | 'align'
  | 'phase'
  | 'tuner'
  | 'space'
  | 'synth'
  | 'mtrans'
  | 'vocoder'
  | 'split'
  | 'formant'
  | 'repair'
  | 'plate'
  | 'conv'
  | 'gate'
  | 'granule'
  | 'midifx'
  | 'shift'
  | 'glitch'
  | 'modal'
  | 'swarm'
  | 'generic';

export interface PluginUiState {
  uiKind: PluginUiKind;
  name: string;
  params: Record<string, number>;
  inPeak: number;
  outPeak: number;
  grDb: number;
  bypassed: boolean;
  strobe?: number;
  erbDelta?: number[];
  vocoderBands?: number[];
}

interface PitchNoteReadout {
  note: string;
  octave: number;
  label: string;
  midi: number;
  cents: number;
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
const CAB_LABELS = ['4x12 BRIT', '2x12 OPEN', '1x15 BASS', 'DIRECT', 'USER IR'] as const;
const AMP_MODELS = ['CLEAN', 'CRUNCH', 'LEAD', 'USER'] as const;

const WEBVIEW_SANDBOX_ATTR = 'allow-scripts' as const;
const WEBVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; connect-src 'none';" as const;

export interface PluginWebviewResource {
  ok: boolean;
  path: string;
  mediaType: string;
  data: ArrayBuffer | null;
}

export interface MountPluginWebviewOptions {
  container: HTMLElement;
  instanceId: string;
  title?: string;
  html?: string;
  url?: string;
  initialParams?: Record<string, number>;
  width?: number;
  height?: number;
  onParamChange?: (paramId: string, value: number) => void;
  onBinaryMessage?: (data: ArrayBuffer) => void;
  onResourceRequest?: (path: string) => Promise<PluginWebviewResource>;
}

export interface PluginWebviewBridge {
  iframe: HTMLIFrameElement;
  sandbox: string;
  postParam: (paramId: string, value: number) => void;
  postTelemetry: (snap: {
    inPeak: number;
    outPeak: number;
    grDb: number;
    bypassed: boolean;
    params?: Record<string, number>;
  }) => void;
  postBinary: (data: ArrayBuffer | Uint8Array) => void;
  dispose: () => void;
}

export function isAllowedWebviewUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'blob:') {
      return true;
    }
    if (parsed.protocol === 'data:') {
      const lower = trimmed.toLowerCase();
      return (
        (lower.startsWith('data:text/html,') || lower.startsWith('data:text/html;')) &&
        trimmed.includes(',')
      );
    }
    return false;
  } catch {
    return false;
  }
}

function buildSandboxedSrcdoc(rawHtml: string): string {
  const escapedCsp = WEBVIEW_CSP.split('"').join('&quot;');
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapedCsp}">`;
  const lower = rawHtml.toLowerCase();
  const headIdx = lower.indexOf('<head>');
  if (headIdx >= 0) {
    return `${rawHtml.slice(0, headIdx + 6)}${cspMeta}${rawHtml.slice(headIdx + 6)}`;
  }
  return `<!doctype html><html><head><meta charset="utf-8">${cspMeta}</head><body>${rawHtml}</body></html>`;
}

/**
 * Mounts an opt-in sandboxed `<iframe sandbox="allow-scripts">` `clap.webview/3` plugin view.
 * Strictly omits `allow-same-origin`, `allow-top-navigation`, `allow-popups`, and `allow-forms`,
 * rejects missing/empty HTML or disallowed URLs (never mounts an empty fallback iframe), and
 * bridges binary `ArrayBuffer` `clap.webview/3` messages alongside parameter/telemetry updates.
 */
export function mountPluginWebview(options: MountPluginWebviewOptions): PluginWebviewBridge {
  const {
    container,
    instanceId,
    title,
    html,
    url,
    initialParams,
    width,
    height,
    onParamChange,
    onBinaryMessage,
    onResourceRequest,
  } = options;

  const trimmedHtml = typeof html === 'string' ? html.trim() : '';
  const trimmedUrl = typeof url === 'string' ? url.trim() : '';
  const hasValidHtml = trimmedHtml.length > 0;
  const hasValidUrl = trimmedUrl.length > 0 && isAllowedWebviewUrl(trimmedUrl);

  if (!hasValidHtml && !hasValidUrl) {
    throw new Error('Plugin view requires non-empty HTML or an allowed https:, blob:, or data:text/html URL');
  }

  const doc = container.ownerDocument;
  const iframe = doc.createElement('iframe');
  iframe.setAttribute('sandbox', WEBVIEW_SANDBOX_ATTR);
  iframe.setAttribute('referrerpolicy', 'no-referrer');
  iframe.setAttribute('title', title || 'Plugin View');
  iframe.style.border = '0';
  iframe.style.display = 'block';
  iframe.style.maxWidth = '100%';
  iframe.style.width = width ? `${Math.max(120, Math.round(width))}px` : '100%';
  iframe.style.height = height ? `${Math.max(64, Math.round(height))}px` : '100%';
  iframe.style.background = 'var(--surface-0)';

  if (hasValidHtml) {
    iframe.srcdoc = buildSandboxedSrcdoc(html!);
  } else {
    iframe.src = trimmedUrl;
  }

  const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null);
  const channel = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;
  let disposed = false;
  let loaded = false;
  const pendingBinary: ArrayBuffer[] = [];
  let lastReportedW = 0;
  let lastReportedH = 0;

  const sendStructured = (payload: Record<string, unknown>, transfer?: Transferable[]): void => {
    if (disposed) return;
    try {
      if (channel) {
        if (transfer && transfer.length > 0) {
          channel.port1.postMessage(payload, transfer);
        } else {
          channel.port1.postMessage(payload);
        }
      } else if (transfer && transfer.length > 0) {
        iframe.contentWindow?.postMessage(payload, '*', transfer);
      } else {
        iframe.contentWindow?.postMessage(payload, '*');
      }
    } catch (err) {
      console.warn('[pluginui] Could not post message to plugin view:', err);
    }
  };

  const syncContainerSize = (rectWidth?: number, rectHeight?: number): void => {
    if (disposed) return;
    const rawW =
      typeof rectWidth === 'number' && Number.isFinite(rectWidth) && rectWidth > 0
        ? rectWidth
        : container.clientWidth || container.getBoundingClientRect().width || 0;
    const rawH =
      typeof rectHeight === 'number' && Number.isFinite(rectHeight) && rectHeight > 0
        ? rectHeight
        : container.clientHeight || container.getBoundingClientRect().height || 0;
    const measuredW = Math.floor(rawW);
    const measuredH = Math.floor(rawH);

    const targetW = width
      ? measuredW > 0
        ? Math.min(Math.round(width), measuredW)
        : Math.max(120, Math.round(width))
      : measuredW;
    const targetH = height ? Math.max(64, Math.round(height)) : measuredH;

    if (width) {
      iframe.style.width = targetW > 0 ? `${targetW}px` : '100%';
    } else {
      iframe.style.width = '100%';
    }
    if (height) {
      iframe.style.height = `${targetH}px`;
    } else {
      iframe.style.height = targetH > 0 ? `${targetH}px` : '100%';
    }

    if (loaded && targetW > 0 && targetH > 0 && (targetW !== lastReportedW || targetH !== lastReportedH)) {
      lastReportedW = targetW;
      lastReportedH = targetH;
      sendStructured({ type: 'resize', instanceId, width: targetW, height: targetH });
    }
  };

  const deliverBinary = (buffer: ArrayBuffer): void => {
    if (disposed) return;
    const targetWin = iframe.contentWindow;
    if (!loaded || !targetWin) {
      if (pendingBinary.length < 64) {
        pendingBinary.push(buffer);
      }
      return;
    }
    try {
      targetWin.postMessage(buffer, '*', [buffer]);
    } catch {
      try {
        targetWin.postMessage(buffer, '*');
      } catch (err) {
        console.warn('[pluginui] Could not post binary clap.webview/3 payload:', err);
      }
    }
  };

  const handleInbound = (data: unknown): void => {
    if (disposed || data == null) return;
    if (data instanceof ArrayBuffer) {
      onBinaryMessage?.(data);
      return;
    }
    if (ArrayBuffer.isView(data)) {
      const copy = new Uint8Array(data.byteLength);
      copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      onBinaryMessage?.(copy.buffer);
      return;
    }
    if (typeof data !== 'object') return;
    const msg = data as Record<string, unknown>;
    if (msg.type === 'param' && (typeof msg.paramId === 'string' || typeof msg.paramId === 'number')) {
      const value = Number(msg.value);
      if (Number.isFinite(value)) {
        onParamChange?.(String(msg.paramId), value);
      }
      return;
    }
    if (msg.type === 'resource' && typeof msg.path === 'string' && onResourceRequest) {
      const reqId = typeof msg.reqId === 'string' || typeof msg.reqId === 'number' ? msg.reqId : undefined;
      void onResourceRequest(msg.path)
        .then((res) => {
          if (disposed) return;
          const transfer = res.data instanceof ArrayBuffer ? [res.data] : undefined;
          sendStructured(
            {
              type: 'resource',
              instanceId,
              ...(reqId !== undefined ? { reqId } : {}),
              path: res.path,
              ok: res.ok,
              mediaType: res.mediaType,
              data: res.data,
            },
            transfer,
          );
        })
        .catch((err) => {
          console.warn('[pluginui] Plugin webview resource request failed:', err);
        });
    }
  };

  if (channel) {
    channel.port1.onmessage = (ev: MessageEvent) => handleInbound(ev.data);
  }

  const onWindowMessage = (ev: MessageEvent): void => {
    if (!iframe.contentWindow || ev.source !== iframe.contentWindow) return;
    handleInbound(ev.data);
  };
  win?.addEventListener('message', onWindowMessage);

  const onLoad = (): void => {
    if (disposed || !iframe.contentWindow) return;
    loaded = true;
    try {
      if (channel) {
        iframe.contentWindow.postMessage(
          { type: 'init', instanceId, params: initialParams ?? {} },
          '*',
          [channel.port2],
        );
      } else {
        iframe.contentWindow.postMessage(
          { type: 'init', instanceId, params: initialParams ?? {} },
          '*',
        );
      }
    } catch (err) {
      console.warn('[pluginui] Could not deliver init message to plugin view:', err);
    }
    while (pendingBinary.length > 0) {
      const next = pendingBinary.shift();
      if (next) deliverBinary(next);
    }
    syncContainerSize();
  };
  iframe.addEventListener('load', onLoad);
  container.appendChild(iframe);
  syncContainerSize();

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      syncContainerSize(entry.contentRect.width, entry.contentRect.height);
    });
    resizeObserver.observe(container);
  }

  return {
    iframe,
    sandbox: iframe.getAttribute('sandbox') ?? WEBVIEW_SANDBOX_ATTR,
    postParam: (paramId: string, value: number) => {
      if (Number.isFinite(value)) {
        sendStructured({ type: 'param', instanceId, paramId, value });
      }
    },
    postTelemetry: (snap) => {
      sendStructured({ type: 'telemetry', instanceId, ...snap });
    },
    postBinary: (data: ArrayBuffer | Uint8Array) => {
      if (disposed) return;
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      deliverBinary(copy.buffer);
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      pendingBinary.length = 0;
      resizeObserver?.disconnect();
      resizeObserver = null;
      iframe.removeEventListener('load', onLoad);
      win?.removeEventListener('message', onWindowMessage);
      if (channel) {
        try {
          channel.port1.close();
          channel.port2.close();
        } catch (err) {
          console.warn('[pluginui] Could not close plugin view message channel:', err);
        }
      }
      iframe.remove();
    },
  };
}

type Render2DContext = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

/**
 * Converts a detected fundamental frequency (Hz) to nearest chromatic note name, octave,
 * MIDI number, and deviation in cents (-50..+50) relative to configurable A4 reference.
 */
function hzToPitchNote(hz: number, a4Ref = 440): PitchNoteReadout | null {
  if (!Number.isFinite(hz) || hz < 20 || hz > 4200) return null;
  const ref = Number.isFinite(a4Ref) && a4Ref >= 400 && a4Ref <= 480 ? a4Ref : 440;
  const midiFloat = 69 + 12 * Math.log2(hz / ref);
  const midi = Math.round(midiFloat);
  const cents = Math.max(-50, Math.min(50, (midiFloat - midi) * 100));
  const noteIdx = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  const note = NOTE_NAMES[noteIdx];
  return {
    note,
    octave,
    label: `${note}${octave}`,
    midi,
    cents: Number(cents.toFixed(1)),
  };
}

function readParam(params: Record<string, number>, keys: readonly string[], fallback: number): number {
  for (const key of keys) {
    const val = params[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return fallback;
}

function drawClampedText(
  ctx: Render2DContext,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
): void {
  if (maxWidth <= 8) return;
  if (typeof ctx.measureText === 'function') {
    const measured = ctx.measureText(text).width;
    if (measured > maxWidth) {
      let end = text.length;
      while (end > 2 && ctx.measureText(`${text.slice(0, end)}…`).width > maxWidth) {
        end -= 1;
      }
      ctx.fillText(`${text.slice(0, end)}…`, x, y, maxWidth);
      return;
    }
  }
  ctx.fillText(text, x, y, maxWidth);
}

const canvases = new Map<
  string,
  {
    canvas: OffscreenCanvas;
    ctx: OffscreenCanvasRenderingContext2D;
    dpr: number;
    palette: TokenPalette;
    state: PluginUiState;
    grHistory: Float32Array;
    grHead: number;
    strobePhase: number;
  }
>();

function drawGrid(ctx: Render2DContext, w: number, h: number, pal: TokenPalette): void {
  ctx.fillStyle = pal.surface0;
  ctx.fillRect(0, 0, w, h);

  const gridW = Math.max(40, w - 42);
  ctx.strokeStyle = colorAlpha(pal.primary, 0.1);
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 1; i < 4; i++) {
    const y = Math.round((h * i) / 4) + 0.5;
    ctx.moveTo(0, y);
    ctx.lineTo(gridW, y);
  }
  for (let i = 1; i < 6; i++) {
    const x = Math.round((gridW * i) / 6) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
  }
  ctx.stroke();
}

function drawMeters(
  ctx: Render2DContext,
  w: number,
  h: number,
  inPeak: number,
  outPeak: number,
  pal: TokenPalette,
): void {
  const barW = 8;
  const inX = w - 38;
  const outX = w - 18;
  const top = 10;
  const barH = Math.max(8, h - 22);

  const drawBar = (x: number, peak: number, color: string, label: string) => {
    ctx.fillStyle = pal.surface2;
    ctx.fillRect(x, top, barW, barH);
    const db = 20 * Math.log10(Math.max(1e-4, peak));
    const norm = Math.max(0, Math.min(1, (db + 48) / 48));
    const fillH = Math.round(norm * barH);
    ctx.fillStyle = peak > 0.98 ? pal.danger : color;
    ctx.fillRect(x, top + barH - fillH, barW, fillH);
    ctx.save();
    ctx.fillStyle = pal.inkSec;
    ctx.font = '600 9px monospace';
    ctx.textAlign = 'center';
    ctx.fillText(label, x + barW / 2, h - 2);
    ctx.restore();
  };

  drawBar(inX, inPeak, pal.accent, 'IN');
  drawBar(outX, outPeak, pal.primary, 'OUT');
}

function normalizeToneKnob(v: number): number {
  if (v >= 0 && v <= 1) return v * 2 - 1;
  return Math.max(-1, Math.min(1, v / 12));
}

/**
 * Pure plugin visualizer draw routine.
 * Strictly guards all text widths inside `plotW` for zero label clipping on Desktop & Mobile.
 */
function renderPluginVisualizer(
  ctx: Render2DContext,
  w: number,
  h: number,
  state: PluginUiState,
  grHistory: Float32Array,
  grHead: number,
  pal: TokenPalette,
  strobePhase = 0,
): void {
  const plotW = Math.max(40, w - 44);
  const maxHeaderW = Math.max(24, plotW - 10);
  const p = state.params;

  drawGrid(ctx, w, h, pal);

  if (state.uiKind === 'amp') {
    const hasExtendedLayout = p['5'] !== undefined || p['6'] !== undefined;
    const rawIn = readParam(p, ['0', 'input', 'gain', 'drive'], 0);
    const drive = hasExtendedLayout
      ? Math.max(0, Math.min(1, (rawIn + 24) / 48))
      : rawIn > 1
        ? Math.min(1, rawIn / 10)
        : Math.max(0, rawIn);
    const profileLite = readParam(p, ['1', 'profile'], 0) >= 0.5;
    const modelIdx = hasExtendedLayout ? Math.max(0, Math.min(3, Math.round(readParam(p, ['2', 'model'], 1)))) : 1;
    const bass = hasExtendedLayout
      ? Math.max(-1, Math.min(1, readParam(p, ['3', 'bass'], 0) / 12))
      : normalizeToneKnob(readParam(p, ['1', 'bass'], 0.5));
    const mid = hasExtendedLayout
      ? Math.max(-1, Math.min(1, readParam(p, ['4', 'mid'], 0) / 12))
      : normalizeToneKnob(readParam(p, ['2', 'mid'], 0.5));
    const treble = hasExtendedLayout
      ? Math.max(-1, Math.min(1, readParam(p, ['5', 'treble'], 0) / 12))
      : normalizeToneKnob(readParam(p, ['3', 'treble'], 0.5));
    const cabIdx = Math.max(
      0,
      Math.min(4, Math.round(readParam(p, hasExtendedLayout ? ['6', 'cab', 'cabinet'] : ['4', 'cab', 'cabinet'], 0))),
    );
    const gateDb = Math.max(-80, Math.min(-20, readParam(p, ['7', 'gate'], -65)));
    const sag = Math.max(0, Math.min(1, readParam(p, ['9', 'sag'], 0)));
    const cabLabel = CAB_LABELS[cabIdx];
    const modelLabel = AMP_MODELS[modelIdx];

    const tubeGain = 1.5 + drive * 6.0 + modelIdx * 0.9;
    ctx.strokeStyle = colorAlpha(pal.accent, 0.28);
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let px = 4; px <= plotW - 4; px++) {
      const t = (px - 4) / Math.max(1, plotW - 8);
      const x = t * 2 - 1;
      const rawAsym = Math.tanh((x + 0.14 * drive) * tubeGain) - Math.tanh(0.14 * drive * tubeGain) * 0.35;
      // 0.4.1 Power-amp Sag softens peaks symmetrically with slight droop compression
      const sagged = rawAsym * (1 - sag * 0.3 * Math.min(1, Math.abs(rawAsym)));
      const cy = h * 0.52 - Math.max(-1, Math.min(1, sagged)) * (h * 0.32);
      if (px === 4) ctx.moveTo(px, cy);
      else ctx.lineTo(px, cy);
    }
    ctx.stroke();

    // Subtle Gate threshold indicator line (param 7: -80..-20 dB)
    const gateNorm = (gateDb + 80) / 60;
    const gateY = Math.max(20, Math.min(h - 14, h - 14 - gateNorm * (h - 36)));
    ctx.strokeStyle = colorAlpha(pal.secondary, 0.42);
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(4, gateY);
    ctx.lineTo(plotW - 4, gateY);
    ctx.stroke();
    ctx.setLineDash([]);

    const evalCabDb = (normX: number): number => {
      if (cabIdx === 3) return 0;
      if (cabIdx === 4) {
        return 1.8 * Math.exp(-Math.pow((normX - 0.28) / 0.16, 2)) - Math.max(0, (normX - 0.78) * 24);
      }
      if (cabIdx === 2) {
        return 3.2 * Math.exp(-Math.pow((normX - 0.16) / 0.14, 2)) - Math.max(0, (normX - 0.58) * 26);
      }
      if (cabIdx === 1) {
        return (
          2.2 * Math.exp(-Math.pow((normX - 0.22) / 0.12, 2)) -
          1.8 * Math.exp(-Math.pow((normX - 0.48) / 0.14, 2)) +
          3.0 * Math.exp(-Math.pow((normX - 0.72) / 0.12, 2)) -
          Math.max(0, (normX - 0.8) * 32)
        );
      }
      return (
        2.8 * Math.exp(-Math.pow((normX - 0.2) / 0.12, 2)) +
        3.4 * Math.exp(-Math.pow((normX - 0.64) / 0.14, 2)) -
        Math.max(0, (normX - 0.74) * 34)
      );
    };

    const evalToneDb = (normX: number): number => {
      const bBell = bass * 8 * Math.exp(-Math.pow((normX - 0.15) / 0.18, 2));
      const mBell = mid * 8 * Math.exp(-Math.pow((normX - 0.48) / 0.16, 2));
      const tBell = treble * 8 * Math.exp(-Math.pow((normX - 0.8) / 0.18, 2));
      return Math.max(-14, Math.min(12, bBell + mBell + tBell + evalCabDb(normX)));
    };

    const baseLineY = h - 12;
    ctx.fillStyle = colorAlpha(pal.amber, 0.15);
    ctx.beginPath();
    ctx.moveTo(4, baseLineY);
    for (let px = 4; px <= plotW - 4; px++) {
      const normX = (px - 4) / Math.max(1, plotW - 8);
      const db = evalToneDb(normX);
      const y = h * 0.56 - (db / 14) * (h * 0.36);
      ctx.lineTo(px, Math.max(18, Math.min(baseLineY, y)));
    }
    ctx.lineTo(plotW - 4, baseLineY);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = pal.amber;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    for (let px = 4; px <= plotW - 4; px++) {
      const normX = (px - 4) / Math.max(1, plotW - 8);
      const db = evalToneDb(normX);
      const y = Math.max(18, Math.min(baseLineY, h * 0.56 - (db / 14) * (h * 0.36)));
      if (px === 4) ctx.moveTo(px, y);
      else ctx.lineTo(px, y);
    }
    ctx.stroke();

    ctx.fillStyle = pal.amber;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `AMP · ${modelLabel} · ${cabLabel}${profileLite ? ' · LITE' : ''}${sag > 0.01 ? ` · SAG ${Math.round(sag * 100)}%` : ''}`,
      6,
      13,
      maxHeaderW,
    );

    if (plotW >= 150) {
      ctx.fillStyle = pal.inkSec;
      ctx.font = '600 9px monospace';
      drawClampedText(
        ctx,
        `B:${Math.round((bass + 1) * 5)} M:${Math.round((mid + 1) * 5)} T:${Math.round((treble + 1) * 5)} · GT:${Math.round(gateDb)}dB · ${profileLite ? 'LITE' : 'FULL'}`,
        6,
        h - 3,
        maxHeaderW,
      );
    }
  } else if (state.uiKind === 'denoise') {
    const reduction = Math.max(0, Math.min(1, readParam(p, ['0', 'reduction'], 0.65)));
    const voiceFocus = Math.max(0, Math.min(1, readParam(p, ['1', 'voiceFocus', 'focus'], 0.5)));
    const breath = Math.max(0, Math.min(1, readParam(p, ['7', 'breath'], 0)));
    const splitX = Math.round(plotW * 0.54);

    const floorY = 20 + reduction * (h - 34);
    ctx.strokeStyle = colorAlpha(pal.danger, 0.55);
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(4, floorY);
    ctx.lineTo(splitX - 6, floorY);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = colorAlpha(pal.accent, 0.18);
    ctx.beginPath();
    ctx.moveTo(4, h - 10);
    for (let px = 4; px <= splitX - 6; px++) {
      const nx = (px - 4) / Math.max(1, splitX - 10);
      const speechWindow =
        Math.exp(-Math.pow((nx - 0.45) / (0.24 - voiceFocus * 0.08), 2)) * (0.45 + voiceFocus * 0.55);
      const breathLift = breath * 0.35 * Math.exp(-Math.pow((nx - 0.78) / 0.16, 2));
      const atten = (1 - reduction) * 0.45 + speechWindow * 0.55 + breathLift;
      const y = h - 10 - Math.max(0.05, Math.min(1, atten)) * (h - 28);
      ctx.lineTo(px, y);
    }
    ctx.lineTo(splitX - 6, h - 10);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = pal.accent;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    for (let px = 4; px <= splitX - 6; px++) {
      const nx = (px - 4) / Math.max(1, splitX - 10);
      const speechWindow =
        Math.exp(-Math.pow((nx - 0.45) / (0.24 - voiceFocus * 0.08), 2)) * (0.45 + voiceFocus * 0.55);
      const breathLift = breath * 0.35 * Math.exp(-Math.pow((nx - 0.78) / 0.16, 2));
      const atten = (1 - reduction) * 0.45 + speechWindow * 0.55 + breathLift;
      const y = h - 10 - Math.max(0.05, Math.min(1, atten)) * (h - 28);
      if (px === 4) ctx.moveTo(px, y);
      else ctx.lineTo(px, y);
    }
    ctx.stroke();

    if (breath > 0.01) {
      ctx.strokeStyle = colorAlpha(pal.amber, 0.72);
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      const bx0 = Math.round(4 + (splitX - 10) * 0.58);
      for (let px = bx0; px <= splitX - 6; px++) {
        const nx = (px - 4) / Math.max(1, splitX - 10);
        const speechWindow =
          Math.exp(-Math.pow((nx - 0.45) / (0.24 - voiceFocus * 0.08), 2)) * (0.45 + voiceFocus * 0.55);
        const breathLift = breath * 0.35 * Math.exp(-Math.pow((nx - 0.78) / 0.16, 2));
        const atten = (1 - reduction) * 0.45 + speechWindow * 0.55 + breathLift;
        const y = h - 10 - Math.max(0.05, Math.min(1, atten)) * (h - 28);
        if (px === bx0) ctx.moveTo(px, y);
        else ctx.lineTo(px, y);
      }
      ctx.stroke();
    }

    const traceW = Math.max(16, plotW - splitX - 4);
    const liveNrDb =
      Math.abs(state.grDb) > 0.05
        ? Math.abs(state.grDb)
        : Math.max(0, 20 * Math.log10(Math.max(1e-4, state.inPeak) / Math.max(1e-4, state.outPeak)));

    ctx.fillStyle = colorAlpha(pal.primary, 0.14);
    ctx.beginPath();
    ctx.moveTo(splitX + 2, 18);
    for (let i = 0; i < grHistory.length; i++) {
      const idx = (grHead + i) % grHistory.length;
      const depth = Math.min(1, Math.abs(grHistory[idx]) / 24);
      const cx = splitX + 2 + (i / Math.max(1, grHistory.length - 1)) * traceW;
      const cy = 18 + depth * (h - 28);
      ctx.lineTo(cx, cy);
    }
    ctx.lineTo(splitX + 2 + traceW, 18);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = pal.primary;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let i = 0; i < grHistory.length; i++) {
      const idx = (grHead + i) % grHistory.length;
      const depth = Math.min(1, Math.abs(grHistory[idx]) / 24);
      const cx = splitX + 2 + (i / Math.max(1, grHistory.length - 1)) * traceW;
      const cy = 18 + depth * (h - 28);
      if (i === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    }
    ctx.stroke();

    const dereverb = Math.max(0, Math.min(1, readParam(p, ['2', 'dereverb'], 0.25)));
    const deltaActive = readParam(p, ['5', 'delta'], 0) >= 0.5;
    const modeIdx = Math.round(readParam(p, ['6', 'mode'], 0));
    const modeLabel = modeIdx >= 2 ? 'LOWLAT' : modeIdx === 1 ? 'STUDIO' : 'STD';
    ctx.fillStyle = deltaActive ? pal.secondary : pal.accent;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `CLEAN · ${modeLabel} · RED ${Math.round(reduction * 100)}% · REV ${Math.round(dereverb * 100)}%${breath > 0.01 ? ` · BRTH ${Math.round(breath * 100)}%` : ''} · NR -${liveNrDb.toFixed(1)}dB${deltaActive ? ' · Δ' : ''}`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'tuner') {
    const a4Ref = readParam(p, ['0', 'a4Ref', 'refHz'], 440);
    const muted = readParam(p, ['1', 'mute'], 0) >= 0.5;
    const detectedHz = readParam(p, ['2', 'detectedHz', 'hz'], 0);
    const explicitCents = p['3'] ?? p['cents'];
    const confidence = Math.max(0, Math.min(1, readParam(p, ['4', 'confidence'], detectedHz > 20 ? 0.9 : 0)));
    const liveStrobe =
      typeof state.strobe === 'number' && Number.isFinite(state.strobe)
        ? state.strobe
        : typeof p['5'] === 'number' && Number.isFinite(p['5'])
          ? p['5']
          : strobePhase;

    const decoded = hzToPitchNote(detectedHz, a4Ref);
    const cents =
      explicitCents !== undefined && Number.isFinite(explicitCents)
        ? Math.max(-50, Math.min(50, explicitCents))
        : (decoded?.cents ?? 0);
    const locked = Boolean(decoded && confidence >= 0.35 && Math.abs(cents) <= 2.5);
    const active = Boolean(decoded && confidence >= 0.35);

    const accent = !active
      ? pal.inkMuted
      : locked
        ? pal.primary
        : Math.abs(cents) <= 12
          ? pal.amber
          : pal.danger;

    const centerX = plotW * 0.5;
    const ringTop = 18;
    const ringBottom = h - 18;
    const centerY = (ringTop + ringBottom) * 0.5;
    const radius = Math.max(14, Math.min((ringBottom - ringTop) * 0.46, plotW * 0.24));
    const phaseRad = (((liveStrobe % 1) + 1) % 1) * Math.PI * 2;
    const segments = 12;

    ctx.save();
    ctx.strokeStyle = pal.border;
    ctx.lineWidth = Math.max(3, Math.min(6, radius * 0.2));
    ctx.beginPath();
    ctx.arc(centerX, centerY, radius, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(3, Math.min(6, radius * 0.2));
    for (let i = 0; i < segments; i += 2) {
      const a0 = phaseRad + (i / segments) * Math.PI * 2;
      const a1 = a0 + (0.72 / segments) * Math.PI * 2;
      ctx.beginPath();
      ctx.arc(centerX, centerY, radius, a0, a1);
      ctx.stroke();
    }

    ctx.textAlign = 'center';
    ctx.fillStyle = accent;
    ctx.font = radius < 20 ? '700 13px monospace' : '700 18px monospace';
    ctx.fillText(active && decoded ? decoded.label : '--', centerX, centerY + (radius < 20 ? 4 : 6));

    const barY = h - 12;
    const barW = Math.max(40, plotW - 16);
    const barX = (plotW - barW) * 0.5;
    ctx.fillStyle = pal.surface2;
    ctx.fillRect(barX, barY, barW, 5);
    ctx.fillStyle = colorAlpha(pal.ink, 0.35);
    ctx.fillRect(barX + barW * 0.5 - 0.5, barY - 1, 1, 7);
    if (active) {
      const needleX = barX + ((cents + 50) / 100) * barW;
      ctx.fillStyle = accent;
      ctx.fillRect(needleX - 2, barY - 2, 4, 9);
    }
    ctx.restore();

    ctx.fillStyle = accent;
    ctx.font = '600 10px monospace';
    const centsStr = active ? `${cents >= 0 ? '+' : ''}${cents.toFixed(1)}¢` : 'LISTEN';
    const hzStr = active && detectedHz > 0 && plotW >= 165 ? ` · ${detectedHz.toFixed(1)}Hz` : '';
    const muteStr = muted ? ' · MUTE' : '';
    drawClampedText(ctx, `TUNER · ${centsStr}${hzStr}${muteStr}`, 6, 13, maxHeaderW);
  } else if (state.uiKind === 'deess') {
    const threshDb = readParam(p, ['0', 'threshold'], -22);
    const rangeDb = Math.max(0, Math.min(18, readParam(p, ['1', 'range'], 8)));
    const centerHz = Math.max(2500, Math.min(12000, readParam(p, ['2', 'center'], 6800)));
    const q = Math.max(0.5, Math.min(6, readParam(p, ['3', 'q'], 1.6)));
    const wideMode = readParam(p, ['5', 'mode'], 0) >= 0.5;
    const deltaActive = readParam(p, ['6', 'delta'], 0) >= 0.5;
    const liveGr = Math.min(0, readParam(p, ['7', 'gr'], state.grDb));
    const splitX = Math.round(plotW * 0.55);

    const logMin = Math.log10(1000);
    const logMax = Math.log10(18000);
    const centerNorm = (Math.log10(centerHz) - logMin) / (logMax - logMin);
    const zeroY = 24;
    const maxDropH = Math.max(18, h - 36);
    const activeCutDb = Math.max(Math.abs(liveGr), rangeDb * 0.35);

    ctx.strokeStyle = colorAlpha(pal.ink, 0.22);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(4, zeroY);
    ctx.lineTo(splitX - 6, zeroY);
    ctx.stroke();

    ctx.fillStyle = deltaActive ? colorAlpha(pal.secondary, 0.24) : colorAlpha(pal.accent, 0.2);
    ctx.beginPath();
    ctx.moveTo(4, zeroY);
    for (let px = 4; px <= splitX - 6; px++) {
      const nx = (px - 4) / Math.max(1, splitX - 10);
      const sigma = wideMode ? 0.55 : Math.max(0.05, 0.22 / Math.sqrt(q));
      const bell = wideMode ? 1 : Math.exp(-Math.pow((nx - centerNorm) / sigma, 2));
      const drop = (Math.min(18, activeCutDb) / 18) * maxDropH * bell;
      ctx.lineTo(px, zeroY + drop);
    }
    ctx.lineTo(splitX - 6, zeroY);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = deltaActive ? pal.secondary : pal.accent;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    for (let px = 4; px <= splitX - 6; px++) {
      const nx = (px - 4) / Math.max(1, splitX - 10);
      const sigma = wideMode ? 0.55 : Math.max(0.05, 0.22 / Math.sqrt(q));
      const bell = wideMode ? 1 : Math.exp(-Math.pow((nx - centerNorm) / sigma, 2));
      const drop = (Math.min(18, activeCutDb) / 18) * maxDropH * bell;
      if (px === 4) ctx.moveTo(px, zeroY + drop);
      else ctx.lineTo(px, zeroY + drop);
    }
    ctx.stroke();

    const traceW = Math.max(16, plotW - splitX - 4);
    ctx.strokeStyle = pal.danger;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let i = 0; i < grHistory.length; i++) {
      const idx = (grHead + i) % grHistory.length;
      const normGr = Math.min(1, Math.abs(grHistory[idx]) / 18);
      const cx = splitX + 2 + (i / Math.max(1, grHistory.length - 1)) * traceW;
      const cy = 20 + normGr * (h - 30);
      if (i === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    }
    ctx.stroke();

    ctx.fillStyle = deltaActive ? pal.secondary : pal.accent;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `DE-ESS · ${(centerHz / 1000).toFixed(1)}kHz · ${threshDb.toFixed(0)}dB · GR ${liveGr.toFixed(1)}dB${deltaActive ? ' · Δ' : ''}`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'sculptor') {
    // Balance: live perceptual band telemetry from engine ERB deltas (strictly real telemetry, zero synthetic waves)
    const depth = Math.max(0, Math.min(1, readParam(p, ['0', 'depth'], 0.45)));
    const tiltDb = Math.max(-6, Math.min(6, readParam(p, ['1', 'tilt'], 0)));
    const lowHz = Math.max(20, Math.min(1000, readParam(p, ['2', 'lowHz'], 80)));
    const highHz = Math.max(2000, Math.min(20000, readParam(p, ['3', 'highHz'], 16000)));
    const sidechain = readParam(p, ['5', 'sidechain'], 0) >= 0.5;
    const deltaActive = readParam(p, ['7', 'delta'], 0) >= 0.5;

    const bands = 32;
    const midY = Math.round(h * 0.54);
    const halfH = Math.max(12, Math.min(midY - 18, h - midY - 10));
    const innerW = Math.max(32, plotW - 8);
    const barStep = innerW / bands;
    const barW = Math.max(1.5, barStep - 1);

    ctx.strokeStyle = colorAlpha(pal.ink, 0.22);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(4, midY + 0.5);
    ctx.lineTo(4 + innerW, midY + 0.5);
    ctx.stroke();

    const erbMin = 21.4 * Math.log10(4.37e-3 * 20 + 1);
    const erbMax = 21.4 * Math.log10(4.37e-3 * 20000 + 1);
    const hasLiveErb = Array.isArray(state.erbDelta) && state.erbDelta.length > 0;

    for (let b = 0; b < bands; b++) {
      const frac = (b + 0.5) / bands;
      const eMid = erbMin + (erbMax - erbMin) * frac;
      const centerHz = (Math.pow(10, eMid / 21.4) - 1) / 4.37e-3;
      const inRange = centerHz >= lowHz && centerHz <= highHz;

      let db = 0;
      if (hasLiveErb && state.erbDelta && b < state.erbDelta.length && Number.isFinite(state.erbDelta[b])) {
        db = Math.max(-6, Math.min(6, state.erbDelta[b]));
      }

      const bx = 4 + b * barStep;
      const bh = Math.round((Math.abs(db) / 6) * halfH);
      ctx.fillStyle = !inRange
        ? colorAlpha(pal.inkSec, 0.22)
        : !hasLiveErb
          ? colorAlpha(pal.inkSec, 0.35)
          : deltaActive
            ? pal.secondary
            : db >= 0
              ? pal.primary
              : pal.accent;
      if (db >= 0) {
        ctx.fillRect(bx, midY - bh, barW, Math.max(1, bh));
      } else {
        ctx.fillRect(bx, midY, barW, Math.max(1, bh));
      }
    }

    ctx.fillStyle = deltaActive ? pal.secondary : pal.primary;
    ctx.font = '600 10px monospace';
    const scLabel = sidechain ? ' · SC' : '';
    const dLabel = deltaActive ? ' · Δ' : '';
    drawClampedText(
      ctx,
      `BALANCE · ${Math.round(depth * 100)}% · TILT ${tiltDb >= 0 ? '+' : ''}${tiltDb.toFixed(1)}dB${scLabel}${dLabel}`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'space') {
    const azDeg = Math.max(-180, Math.min(180, readParam(p, ['0', 'azimuth'], 0)));
    const elDeg = Math.max(-90, Math.min(90, readParam(p, ['1', 'elevation'], 0)));
    const distM = Math.max(0.2, Math.min(20, readParam(p, ['2', 'distance'], 1)));
    const spread = Math.max(0, Math.min(1, readParam(p, ['3', 'spread'], 0.25)));
    const orbitHz = Math.max(0, Math.min(4, readParam(p, ['4', 'orbitHz'], 0)));
    const isObject = readParam(p, ['6', 'mode'], 1) >= 0.5;

    const cx = plotW * 0.5;
    const cy = Math.round((h + 14) * 0.5);
    const maxR = Math.max(16, Math.min(plotW * 0.34, (h - 24) * 0.46));

    ctx.strokeStyle = colorAlpha(pal.accent, 0.24);
    ctx.lineWidth = 1;
    for (const frac of [0.38, 0.7, 1.0]) {
      ctx.beginPath();
      ctx.arc(cx, cy, maxR * frac, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(cx - maxR, cy);
    ctx.lineTo(cx + maxR, cy);
    ctx.moveTo(cx, cy - maxR);
    ctx.lineTo(cx, cy + maxR);
    ctx.stroke();

    ctx.fillStyle = pal.inkSec;
    ctx.beginPath();
    ctx.arc(cx, cy, 3, 0, Math.PI * 2);
    ctx.fill();

    const distNorm = Math.max(0.18, Math.min(1, Math.log10(distM / 0.2 + 1) / Math.log10(101)));
    const elevScale = Math.cos((elDeg * Math.PI) / 180);
    const azRad = (azDeg * Math.PI) / 180;
    const r = maxR * distNorm * Math.max(0.15, elevScale);
    const sx = cx + Math.sin(azRad) * r;
    const sy = cy - Math.cos(azRad) * r;

    if (spread > 0.02) {
      const baseAngle = azRad - Math.PI * 0.5;
      const halfArc = spread * Math.PI * 0.65;
      ctx.strokeStyle = colorAlpha(pal.primary, 0.45);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, r, baseAngle - halfArc, baseAngle + halfArc);
      ctx.stroke();
    }

    ctx.strokeStyle = pal.accent;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(sx, sy);
    ctx.stroke();

    const dotR = 3.5 + (elDeg / 90) * 2;
    ctx.fillStyle = elDeg >= 0 ? pal.primary : pal.amber;
    ctx.beginPath();
    ctx.arc(sx, sy, Math.max(2.5, dotR), 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = pal.accent;
    ctx.font = '600 10px monospace';
    const modeTag = isObject ? 'OBJ' : 'DOME';
    const orbTag = orbitHz > 0.01 ? ` · ${orbitHz.toFixed(1)}Hz` : '';
    drawClampedText(
      ctx,
      `ORBIT · ${modeTag} · AZ ${Math.round(azDeg)}° EL ${Math.round(elDeg)}°${orbTag}`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'phase') {
    const delayMs = Math.max(0, Math.min(5.33, readParam(p, ['0', 'delayMs'], 0)));
    const deg = Math.max(0, Math.min(360, readParam(p, ['1', 'rotation', 'phase'], 0)));
    const invert = readParam(p, ['2', 'invert', 'polarity'], 0) >= 0.5;
    const autoLock = readParam(p, ['3', 'autoLock'], 0) >= 0.5;
    const corr = Math.max(-1, Math.min(1, readParam(p, ['6', 'correlation'], 1)));
    const lockedMs = Math.max(-5.33, Math.min(5.33, readParam(p, ['7', 'lockedMs'], delayMs)));
    const activeDelayMs = autoLock ? lockedMs : delayMs;

    const cx = plotW * 0.34;
    const cy = Math.round((h + 14) * 0.5);
    const r = Math.max(14, Math.min(plotW * 0.22, (h - 24) * 0.44));
    ctx.strokeStyle = colorAlpha(pal.accent, 0.28);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
    const rad = ((deg - 90) * Math.PI) / 180;
    ctx.strokeStyle = invert ? pal.secondary : pal.primary;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(rad) * r, cy + Math.sin(rad) * r);
    ctx.stroke();

    // Right-side correlation meter (-1 .. +1) and signed lead/lag delay bar (-5.33 .. +5.33 ms)
    const barX = Math.round(plotW * 0.56);
    const barW = Math.max(28, plotW - barX - 8);
    const barY = cy - 9;
    const midX = barX + barW * 0.5;
    ctx.fillStyle = colorAlpha(pal.ink, 0.12);
    ctx.fillRect(barX, barY, barW, 8);
    ctx.strokeStyle = colorAlpha(pal.ink, 0.3);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(midX, barY - 2);
    ctx.lineTo(midX, barY + 10);
    ctx.stroke();
    const corrPx = (corr * 0.5) * barW;
    ctx.fillStyle = corr >= 0.25 ? pal.primary : corr >= -0.1 ? pal.amber : pal.danger;
    ctx.fillRect(corrPx >= 0 ? midX : midX + corrPx, barY, Math.max(2, Math.abs(corrPx)), 8);

    // Signed lead/lag bar (-5.33 .. +5.33 ms)
    const delayBarY = cy + 5;
    ctx.fillStyle = colorAlpha(pal.ink, 0.1);
    ctx.fillRect(barX, delayBarY, barW, 6);
    ctx.strokeStyle = colorAlpha(pal.ink, 0.3);
    ctx.beginPath();
    ctx.moveTo(midX, delayBarY - 2);
    ctx.lineTo(midX, delayBarY + 8);
    ctx.stroke();
    const delayPx = (activeDelayMs / 5.33) * (barW * 0.5);
    ctx.fillStyle = activeDelayMs < -0.005 ? pal.secondary : pal.accent;
    ctx.fillRect(delayPx >= 0 ? midX : midX + delayPx, delayBarY, Math.max(2, Math.abs(delayPx)), 6);

    const delaySign = activeDelayMs > 0.005 && autoLock ? '+' : '';
    ctx.fillStyle = invert ? pal.secondary : autoLock ? pal.accent : pal.primary;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `PHASE · ${deg.toFixed(0)}° · ${delaySign}${activeDelayMs.toFixed(2)}ms · r=${corr.toFixed(2)}${autoLock ? ' · LOCK' : ''}${invert ? ' · Ø' : ''}`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'align') {
    const tight = Math.max(0, Math.min(1, readParam(p, ['0', 'timing', 'tightness'], 0.8)));
    const maxShift = Math.max(5, Math.min(120, readParam(p, ['2', 'maxShift'], 50)));
    const delayMs = Math.max(-maxShift, Math.min(maxShift, readParam(p, ['7', 'liveShift', 'delayMs'], 0)));
    const midY = Math.round((h + 14) * 0.5);
    const innerW = Math.max(24, plotW - 16);
    ctx.strokeStyle = colorAlpha(pal.ink, 0.2);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(8, midY);
    ctx.lineTo(8 + innerW, midY);
    ctx.stroke();
    const normShift = (delayMs + maxShift) / (maxShift * 2);
    const markerX = 8 + normShift * innerW;
    ctx.fillStyle = pal.primary;
    ctx.fillRect(markerX - 2, midY - 12, 4, 24);
    ctx.fillStyle = pal.accent;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `ALIGN · ${delayMs >= 0 ? '+' : ''}${delayMs.toFixed(2)}ms · ${Math.round(tight * 100)}%`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'synth') {
    const engineIdx = Math.max(0, Math.min(7, Math.round(readParam(p, ['0', 'engine'], 0))));
    const shape = Math.max(0, Math.min(1, readParam(p, ['1', 'shape'], 0.65)));
    const detune = Math.max(0, Math.min(50, readParam(p, ['3', 'detune'], 8)));
    const filtMode = Math.max(0, Math.min(7, Math.round(readParam(p, ['6', 'filterMode'], 0))));
    const cutoffHz = Math.max(40, Math.min(18000, readParam(p, ['7', 'cutoff'], 4200)));
    const res = Math.max(0, Math.min(0.95, readParam(p, ['8', 'resonance'], 0.2)));
    const ampAtk = Math.max(0.001, Math.min(4, readParam(p, ['11', 'ampAttack'], 0.008)));
    const ampDec = Math.max(0.005, Math.min(6, readParam(p, ['12', 'ampDecay'], 0.35)));
    const ampSus = Math.max(0, Math.min(1, readParam(p, ['13', 'ampSustain'], 0.72)));
    const ampRel = Math.max(0.005, Math.min(8, readParam(p, ['14', 'ampRelease'], 0.28)));
    const voiceModeIdx = Math.max(0, Math.min(2, Math.round(readParam(p, ['27', 'voiceMode'], 0))));
    const noteWave = Math.max(-1, Math.min(5, Math.round(readParam(p, ['28', 'noteWave'], -1))));
    const noteLpfHz = Math.max(20, Math.min(20000, readParam(p, ['29', 'noteLpf'], 20000)));
    const noteHpfHz = Math.max(20, Math.min(16000, readParam(p, ['30', 'noteHpf'], 20)));

    const splitX = Math.round(plotW * 0.44);
    const midY = Math.round((h + 14) * 0.5);
    const waveAmp = Math.max(10, (h - 28) * 0.42);

    // Left half: live oscillator waveform preview (VA Dual / TZFM / Wavetable / SuperSaw / Warm Tine FM)
    ctx.strokeStyle = pal.primary;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    for (let px = 4; px <= splitX - 6; px++) {
      const t = (px - 4) / Math.max(1, splitX - 10);
      const ph = t * 2; // 2 cycles
      const frac = ph - Math.floor(ph);
      let s = 0;
      if (engineIdx === 0) {
        const saw = 2 * frac - 1;
        const pw = 0.15 + shape * 0.7;
        const pulse = frac < pw ? 1 : -1;
        s = saw * (1 - shape * 0.55) + pulse * (shape * 0.55);
      } else if (engineIdx === 1) {
        const modIdx = 0.4 + shape * 5.5;
        s = Math.sin(ph * Math.PI * 2 + modIdx * Math.sin(ph * Math.PI * 4));
      } else if (engineIdx === 2) {
        const h2 = Math.sin(ph * Math.PI * 4) * (0.45 * shape);
        const h3 = Math.sin(ph * Math.PI * 6) * (0.35 * Math.sin(shape * Math.PI));
        const h5 = Math.sin(ph * Math.PI * 10) * (0.28 * shape * shape);
        s = Math.max(-1, Math.min(1, Math.sin(ph * Math.PI * 2) * (1 - shape * 0.3) + h2 + h3 + h5));
      } else if (engineIdx === 3) {
        const spread = 0.015 + (detune / 50) * 0.16;
        let acc = 0;
        for (let k = -3; k <= 3; k++) {
          const pDet = ph * (1 + k * spread) + k * 0.11;
          const fDet = pDet - Math.floor(pDet);
          const w = k === 0 ? 1 : 0.45 + shape * 0.45;
          acc += (2 * fDet - 1) * w;
        }
        s = Math.max(-1, Math.min(1, acc / 4.2));
      } else if (engineIdx === 4) {
        const tine = Math.sin(ph * Math.PI * 14) * (0.18 + shape * 0.38) * Math.exp(-t * 1.4);
        const body = Math.sin(ph * Math.PI * 2 + (0.25 + shape * 0.9) * Math.sin(ph * Math.PI * 2));
        s = Math.max(-1, Math.min(1, body * 0.78 + tine));
      } else if (engineIdx === 5) {
        const saw = 2 * frac - 1;
        const acidSq = frac < 0.38 ? 0.92 : -0.82 + 0.35 * (frac - 0.38);
        s = Math.max(-1, Math.min(1, saw * (1 - shape) + acidSq * shape));
      } else if (engineIdx === 6) {
        const spread = 0.012 + (detune / 50) * 0.18;
        let acc = 0;
        for (let k = -4; k <= 4; k++) {
          const pDet = ph * (1 + k * spread * (0.6 + shape * 0.8)) + k * 0.17;
          acc += Math.sin(pDet * Math.PI * 2) * (k === 0 ? 1 : 0.42);
        }
        s = Math.max(-1, Math.min(1, acc / 3.6));
      } else {
        const foldGain = 1 + shape * 3.5;
        s = Math.sin(foldGain * Math.PI * 0.5 * Math.sin(ph * Math.PI * 2));
      }
      const cy = midY - s * waveAmp;
      if (px === 4) ctx.moveTo(px, cy);
      else ctx.lineTo(px, cy);
    }
    ctx.stroke();

    // Right half: ZDF filter magnitude curve + subtle Amp ADSR silhouette
    const fX0 = splitX + 4;
    const fW = Math.max(20, plotW - fX0 - 4);
    const fBottom = h - 10;
    const fTop = 18;
    const fH = Math.max(16, fBottom - fTop);
    const logMin = Math.log10(40);
    const logMax = Math.log10(18000);
    const cutNorm = (Math.log10(cutoffHz) - logMin) / (logMax - logMin);

    // Subtle Amp ADSR envelope contour behind filter response
    const totalEnv = Math.max(0.1, ampAtk + ampDec + 0.35 + ampRel);
    const xAtk = fX0 + Math.min(0.3, ampAtk / totalEnv) * fW;
    const xDec = xAtk + Math.min(0.35, ampDec / totalEnv) * fW;
    const xSus = Math.min(fX0 + fW * 0.78, xDec + fW * 0.22);
    ctx.strokeStyle = colorAlpha(pal.amber, 0.5);
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(fX0, fBottom);
    ctx.lineTo(xAtk, fTop + 4);
    ctx.lineTo(xDec, fBottom - ampSus * (fH - 4));
    ctx.lineTo(xSus, fBottom - ampSus * (fH - 4));
    ctx.lineTo(fX0 + fW, fBottom);
    ctx.stroke();

    const evalFilterMag = (dist: number): number => {
      if (filtMode === 0 || filtMode === 1 || filtMode === 4 || filtMode === 6 || filtMode === 7) {
        const slope =
          filtMode === 0 ? 18 : filtMode === 4 ? 14 : filtMode === 1 ? 11 : filtMode === 7 ? 10 : 9;
        return dist <= 0 ? 0.58 : 0.58 / (1 + Math.pow(dist * slope, 2));
      }
      if (filtMode === 2) {
        return 0.62 * Math.exp(-Math.pow(dist / 0.16, 2));
      }
      if (filtMode === 5) {
        return 0.54 * (0.65 / (1 + Math.pow(Math.max(0, dist) * 12, 2)) + 0.55 * Math.exp(-Math.pow(dist / 0.14, 2)));
      }
      return dist >= 0 ? 0.58 : 0.58 / (1 + Math.pow(-dist * 12, 2));
    };

    ctx.fillStyle = colorAlpha(pal.accent, 0.16);
    ctx.beginPath();
    ctx.moveTo(fX0, fBottom);
    for (let i = 0; i <= 40; i++) {
      const u = i / 40;
      const dist = u - cutNorm;
      const mag = evalFilterMag(dist);
      const peak = res * 0.42 * Math.exp(-Math.pow(dist / 0.055, 2));
      const y = fBottom - Math.min(1, mag + peak) * fH;
      ctx.lineTo(fX0 + u * fW, y);
    }
    ctx.lineTo(fX0 + fW, fBottom);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = pal.accent;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    for (let i = 0; i <= 40; i++) {
      const u = i / 40;
      const dist = u - cutNorm;
      const mag = evalFilterMag(dist);
      const peak = res * 0.42 * Math.exp(-Math.pow(dist / 0.055, 2));
      const y = fBottom - Math.min(1, mag + peak) * fH;
      if (i === 0) ctx.moveTo(fX0 + u * fW, y);
      else ctx.lineTo(fX0 + u * fW, y);
    }
    ctx.stroke();

    const engNames = ['VA DUAL', 'TZFM', 'WAVETABLE', 'SUPERSAW', 'TINE FM', 'ACID', 'DELTA', 'FOLDFM'] as const;
    const voiceModeNames = ['POLY', 'MONO', 'LEG'] as const;
    const noteWaveNames = ['SIN', 'TRI', 'SAW', 'SQR', 'RHO', 'SSW'] as const;
    const cutStr = cutoffHz >= 1000 ? `${(cutoffHz / 1000).toFixed(1)}kHz` : `${Math.round(cutoffHz)}Hz`;
    const noteBadges: string[] = [];
    if (noteWave >= 0 && noteWave < noteWaveNames.length) {
      noteBadges.push(`NW:${noteWaveNames[noteWave]}`);
    }
    if (noteLpfHz < 19900) {
      noteBadges.push(`NLPF:${noteLpfHz >= 1000 ? `${(noteLpfHz / 1000).toFixed(1)}k` : Math.round(noteLpfHz)}`);
    }
    if (noteHpfHz > 25) {
      noteBadges.push(`NHPF:${noteHpfHz >= 1000 ? `${(noteHpfHz / 1000).toFixed(1)}k` : Math.round(noteHpfHz)}`);
    }
    ctx.fillStyle = pal.primary;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `SYNTH · ${engNames[engineIdx]} · ${voiceModeNames[voiceModeIdx]} · ${cutStr} · Q ${Math.round(res * 100)}%${noteBadges.length > 0 ? ` · ${noteBadges.join(' ')}` : ''}`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'mtrans') {
    const lowXo = Math.max(60, Math.min(800, readParam(p, ['0', 'lowXo'], 220)));
    const highXo = Math.max(1200, Math.min(10000, readParam(p, ['1', 'highXo'], 3200)));
    const singleBand = readParam(p, ['15', 'bands'], 0) >= 0.5;
    const bands = [
      {
        label: 'LOW',
        att: Math.max(-1, Math.min(1, readParam(p, ['2', 'lowAttack'], 0))),
        sus: Math.max(-1, Math.min(1, readParam(p, ['3', 'lowSustain'], 0))),
      },
      {
        label: 'MID',
        att: Math.max(-1, Math.min(1, readParam(p, ['4', 'midAttack'], 0))),
        sus: Math.max(-1, Math.min(1, readParam(p, ['5', 'midSustain'], 0))),
      },
      {
        label: 'HIGH',
        att: Math.max(-1, Math.min(1, readParam(p, ['6', 'highAttack'], 0))),
        sus: Math.max(-1, Math.min(1, readParam(p, ['7', 'highSustain'], 0))),
      },
    ];

    const midY = Math.round(h * 0.56);
    const maxBarH = Math.max(10, Math.min(midY - 18, h - midY - 12));
    const innerW = Math.max(48, plotW - 12);

    ctx.strokeStyle = colorAlpha(pal.ink, 0.22);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(6, midY + 0.5);
    ctx.lineTo(6 + innerW, midY + 0.5);
    ctx.stroke();

    if (singleBand) {
      // 0.4.1 1-Band zero-dispersion broadband transient response
      const b = bands[0];
      const cx = 6 + innerW * 0.5;
      const bw = Math.max(10, Math.min(28, innerW * 0.16));

      const attH = Math.round(Math.abs(b.att) * maxBarH);
      ctx.fillStyle = b.att >= 0 ? pal.primary : pal.amber;
      ctx.fillRect(cx - bw - 3, b.att >= 0 ? midY - attH : midY, bw, Math.max(2, attH));

      const susH = Math.round(Math.abs(b.sus) * maxBarH);
      ctx.fillStyle = b.sus >= 0 ? pal.accent : pal.secondary;
      ctx.fillRect(cx + 3, b.sus >= 0 ? midY - susH : midY, bw, Math.max(2, susH));

      ctx.save();
      ctx.fillStyle = pal.inkSec;
      ctx.font = '600 9px monospace';
      ctx.textAlign = 'center';
      ctx.fillText('ATK', cx - bw * 0.5 - 3, h - 2);
      ctx.fillText('SUS', cx + bw * 0.5 + 3, h - 2);
      ctx.restore();
    } else {
      const logMin = Math.log10(40);
      const logMax = Math.log10(16000);
      const x1 = 6 + ((Math.log10(lowXo) - logMin) / (logMax - logMin)) * innerW;
      const x2 = 6 + ((Math.log10(highXo) - logMin) / (logMax - logMin)) * innerW;

      ctx.strokeStyle = colorAlpha(pal.accent, 0.45);
      ctx.setLineDash([3, 2]);
      ctx.beginPath();
      ctx.moveTo(x1, 18);
      ctx.lineTo(x1, h - 12);
      ctx.moveTo(x2, 18);
      ctx.lineTo(x2, h - 12);
      ctx.stroke();
      ctx.setLineDash([]);

      const zones: Array<[number, number]> = [
        [6, x1],
        [x1, x2],
        [x2, 6 + innerW],
      ];
      bands.forEach((b, idx) => {
        const [z0, z1] = zones[idx];
        const zw = Math.max(14, z1 - z0);
        const bw = Math.max(4, Math.min(16, (zw - 10) * 0.44));
        const cx = (z0 + z1) * 0.5;

        const attH = Math.round(Math.abs(b.att) * maxBarH);
        ctx.fillStyle = b.att >= 0 ? pal.primary : pal.amber;
        ctx.fillRect(cx - bw - 1.5, b.att >= 0 ? midY - attH : midY, bw, Math.max(2, attH));

        const susH = Math.round(Math.abs(b.sus) * maxBarH);
        ctx.fillStyle = b.sus >= 0 ? pal.accent : pal.secondary;
        ctx.fillRect(cx + 1.5, b.sus >= 0 ? midY - susH : midY, bw, Math.max(2, susH));

        ctx.save();
        ctx.fillStyle = pal.inkSec;
        ctx.font = '600 9px monospace';
        ctx.textAlign = 'center';
        ctx.fillText(b.label, cx, h - 2);
        ctx.restore();
      });
    }

    const hard = Math.max(0, Math.min(1, readParam(p, ['12', 'hard'], 0)));
    const delta = readParam(p, ['13', 'delta'], 0) >= 0.5;
    const speed = Math.max(0, Math.min(1, readParam(p, ['14', 'speed'], 0.5)));
    ctx.fillStyle = delta ? pal.secondary : pal.primary;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      singleBand
        ? `MTRANS · 1-BAND · SPD ${Math.round(speed * 100)}%${hard > 0.02 ? ` · HRD ${Math.round(hard * 100)}%` : ''}${delta ? ' · Δ' : ''}`
        : `MTRANS · XO ${Math.round(lowXo)}Hz / ${(highXo / 1000).toFixed(1)}kHz · SPD ${Math.round(speed * 100)}%${hard > 0.02 ? ` · HRD ${Math.round(hard * 100)}%` : ''}${delta ? ' · Δ' : ''}`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'vocoder') {
    const modeIdx = Math.max(0, Math.min(2, Math.round(readParam(p, ['0', 'mode'], 0))));
    const chordIdx = Math.max(0, Math.min(3, Math.round(readParam(p, ['2', 'chord'], 1))));
    const formantSt = Math.max(-12, Math.min(12, readParam(p, ['5', 'formant'], 0)));
    const unvoiced = Math.max(0, Math.min(1, readParam(p, ['6', 'unvoiced'], 0.35)));
    const carrierIdx = Math.max(0, Math.min(2, Math.round(readParam(p, ['14', 'carrier'], 1))));
    const bands = 24;
    const innerW = Math.max(36, plotW - 12);
    const barStep = innerW / bands;
    const barW = Math.max(2, barStep - 1.5);
    const baseY = h - 10;
    const maxH = Math.max(14, h - 28);

    const liveBands = new Array<number>(bands).fill(0);
    let maxBand = 0;
    for (let b = 0; b < bands; b++) {
      const fromArr =
        state.vocoderBands && b < state.vocoderBands.length ? state.vocoderBands[b] : undefined;
      const fromParam = p[String(100 + b)];
      const raw =
        typeof fromArr === 'number' && Number.isFinite(fromArr)
          ? fromArr
          : typeof fromParam === 'number' && Number.isFinite(fromParam)
            ? fromParam
            : 0;
      const clamped = Math.max(0, Math.min(1, raw));
      liveBands[b] = clamped;
      if (clamped > maxBand) maxBand = clamped;
    }

    for (let b = 0; b < bands; b++) {
      const u = (b + 0.5) / bands;
      const env = liveBands[b];
      const bx = 6 + b * barStep;
      if (maxBand < 1e-4) {
        ctx.fillStyle = colorAlpha(pal.ink, 0.16);
        ctx.fillRect(bx, baseY - 2, barW, 2);
      } else {
        const bh = Math.round(env * maxH);
        ctx.fillStyle = u > 0.76 && unvoiced > 0.2 ? pal.amber : b % 2 === 0 ? pal.accent : pal.primary;
        ctx.fillRect(bx, baseY - Math.max(2, bh), barW, Math.max(2, bh));
      }
    }

    const modeLabels = ['INT', 'SC MOD', 'SC CAR'] as const;
    const carrierLabels = ['MIDI', 'CHORD', 'EXT'] as const;
    const chordLabels = ['SAW', '5TH', 'MIN', 'MAJ'] as const;
    ctx.fillStyle = pal.accent;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `VOCODER · ${carrierLabels[carrierIdx]} · ${modeLabels[modeIdx]} · ${chordLabels[chordIdx]} · FMT ${formantSt >= 0 ? '+' : ''}${formantSt.toFixed(1)}st`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'split') {
    const modeIdx = Math.max(0, Math.min(3, Math.round(readParam(p, ['0', 'mode'], 0))));
    const lowMidHz = Math.max(60, Math.min(1000, readParam(p, ['1', 'lowMid'], 250)));
    const midHighHz = Math.max(1000, Math.min(12000, readParam(p, ['2', 'midHigh'], 3000)));
    const bands = [
      {
        label: modeIdx === 1 ? 'MID' : modeIdx === 2 ? 'CH A' : modeIdx === 3 ? 'HARM' : 'LOW',
        gainDb: Math.max(-24, Math.min(12, readParam(p, ['3'], 0))),
        width: Math.max(0, Math.min(2, readParam(p, ['4'], 1))),
        drive: Math.max(0, Math.min(1, readParam(p, ['5'], 0))),
        solo: readParam(p, ['6'], 0) >= 0.5,
        mute: readParam(p, ['7'], 0) >= 0.5,
      },
      {
        label: modeIdx === 1 ? 'SIDE' : modeIdx === 2 ? 'CH B' : modeIdx === 3 ? 'PERC' : 'MID',
        gainDb: Math.max(-24, Math.min(12, readParam(p, ['8'], 0))),
        width: Math.max(0, Math.min(2, readParam(p, ['9'], 1))),
        drive: Math.max(0, Math.min(1, readParam(p, ['10'], 0))),
        solo: readParam(p, ['11'], 0) >= 0.5,
        mute: readParam(p, ['12'], 0) >= 0.5,
      },
      {
        label: modeIdx === 1 ? 'AIR' : modeIdx === 2 ? 'CH C' : modeIdx === 3 ? 'RESID' : 'HIGH',
        gainDb: Math.max(-24, Math.min(12, readParam(p, ['13'], 0))),
        width: Math.max(0, Math.min(2, readParam(p, ['14'], 1))),
        drive: Math.max(0, Math.min(1, readParam(p, ['15'], 0))),
        solo: readParam(p, ['16'], 0) >= 0.5,
        mute: readParam(p, ['17'], 0) >= 0.5,
      },
    ];
    const anySolo = bands.some((b) => b.solo);
    const innerW = Math.max(48, plotW - 12);
    const midY = Math.round(h * 0.56);
    const maxBarH = Math.max(10, Math.min(midY - 18, h - midY - 12));

    ctx.strokeStyle = colorAlpha(pal.ink, 0.22);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(6, midY + 0.5);
    ctx.lineTo(6 + innerW, midY + 0.5);
    ctx.stroke();

    const logMin = Math.log10(40);
    const logMax = Math.log10(16000);
    const x1 =
      modeIdx === 0
        ? 6 + ((Math.log10(lowMidHz) - logMin) / (logMax - logMin)) * innerW
        : 6 + innerW / 3;
    const x2 =
      modeIdx === 0
        ? 6 + ((Math.log10(midHighHz) - logMin) / (logMax - logMin)) * innerW
        : 6 + (innerW * 2) / 3;

    ctx.strokeStyle = colorAlpha(pal.accent, 0.45);
    ctx.setLineDash([3, 2]);
    ctx.beginPath();
    ctx.moveTo(x1, 18);
    ctx.lineTo(x1, h - 12);
    ctx.moveTo(x2, 18);
    ctx.lineTo(x2, h - 12);
    ctx.stroke();
    ctx.setLineDash([]);

    const zones: Array<[number, number]> = [
      [6, x1],
      [x1, x2],
      [x2, 6 + innerW],
    ];
    bands.forEach((b, idx) => {
      const [z0, z1] = zones[idx];
      const zw = Math.max(16, z1 - z0);
      const cx = (z0 + z1) * 0.5;
      const audible = !b.mute && (!anySolo || b.solo);
      const gainNorm = b.gainDb >= 0 ? b.gainDb / 12 : b.gainDb / 24;
      const barH = Math.round(Math.abs(gainNorm) * maxBarH);
      const bw = Math.max(6, Math.min(22, zw * 0.44));

      ctx.fillStyle = !audible
        ? colorAlpha(pal.inkMuted, 0.25)
        : b.drive > 0.35
          ? pal.amber
          : idx === 1
            ? pal.accent
            : pal.primary;
      ctx.fillRect(
        cx - bw * 0.5,
        gainNorm >= 0 ? midY - Math.max(2, barH) : midY,
        bw,
        Math.max(2, barH),
      );

      // Stereo width indicator line
      const halfW = Math.min(zw * 0.44, (b.width * 0.5) * (zw * 0.44));
      ctx.strokeStyle = audible ? colorAlpha(pal.accent, 0.65) : colorAlpha(pal.inkMuted, 0.25);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx - halfW, 20);
      ctx.lineTo(cx + halfW, 20);
      ctx.stroke();

      const tag = b.solo ? `${b.label} S` : b.mute ? `${b.label} M` : b.label;
      ctx.save();
      ctx.fillStyle = b.solo ? pal.amber : b.mute ? pal.danger : pal.inkSec;
      ctx.font = '600 9px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(tag, cx, h - 2);
      ctx.restore();
    });

    const modeNames = ['MULTIBAND', 'MID-SIDE', 'PARALLEL', 'HPSS'] as const;
    const xoSuffix =
      modeIdx === 0 ? ` · ${Math.round(lowMidHz)}Hz / ${(midHighHz / 1000).toFixed(1)}kHz` : '';
    ctx.fillStyle = pal.primary;
    ctx.font = '600 10px monospace';
    drawClampedText(ctx, `SPLIT · ${modeNames[modeIdx]}${xoSuffix}`, 6, 13, maxHeaderW);
  } else if (state.uiKind === 'formant') {
    const throatSt = Math.max(-12, Math.min(12, readParam(p, ['0', 'throat'], 0)));
    const gender = Math.max(-1, Math.min(1, readParam(p, ['1', 'gender'], 0)));
    const breath = Math.max(0, Math.min(1, readParam(p, ['2', 'breath'], 0)));
    const presenceDb = Math.max(-6, Math.min(6, readParam(p, ['3', 'presence'], 0)));
    const delta = readParam(p, ['5', 'delta'], 0) >= 0.5;

    const innerW = Math.max(48, plotW - 12);
    const baseY = h - 10;
    const topY = 18;
    const plotH = Math.max(16, baseY - topY);
    const basePeaks = [0.22, 0.48, 0.74];
    const shiftFrac = (throatSt / 24) * 0.28 + gender * 0.12;

    // Reference vocal-tract contour (unshifted)
    ctx.strokeStyle = colorAlpha(pal.ink, 0.25);
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= 48; i++) {
      const u = i / 48;
      let env = 0.16;
      for (let k = 0; k < basePeaks.length; k++) {
        const d = (u - basePeaks[k]) / 0.1;
        env += Math.exp(-d * d) * (0.52 - k * 0.1);
      }
      const y = baseY - Math.min(1, env) * plotH;
      if (i === 0) ctx.moveTo(6 + u * innerW, y);
      else ctx.lineTo(6 + u * innerW, y);
    }
    ctx.stroke();

    // Shifted formant envelope with presence tilt & breath sheen
    ctx.fillStyle = colorAlpha(delta ? pal.secondary : pal.accent, 0.18);
    ctx.beginPath();
    ctx.moveTo(6, baseY);
    for (let i = 0; i <= 48; i++) {
      const u = i / 48;
      let env = 0.16;
      for (let k = 0; k < basePeaks.length; k++) {
        const c = Math.max(0.06, Math.min(0.94, basePeaks[k] + shiftFrac));
        const d = (u - c) / 0.1;
        env += Math.exp(-d * d) * (0.55 - k * 0.1);
      }
      if (u > 0.5) {
        env += (presenceDb / 6) * 0.16 * ((u - 0.5) / 0.5);
      }
      if (u > 0.72) {
        env += breath * 0.28 * ((u - 0.72) / 0.28);
      }
      const y = baseY - Math.max(0.04, Math.min(1, env)) * plotH;
      ctx.lineTo(6 + u * innerW, y);
    }
    ctx.lineTo(6 + innerW, baseY);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = delta ? pal.secondary : pal.accent;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    for (let i = 0; i <= 48; i++) {
      const u = i / 48;
      let env = 0.16;
      for (let k = 0; k < basePeaks.length; k++) {
        const c = Math.max(0.06, Math.min(0.94, basePeaks[k] + shiftFrac));
        const d = (u - c) / 0.1;
        env += Math.exp(-d * d) * (0.55 - k * 0.1);
      }
      if (u > 0.5) {
        env += (presenceDb / 6) * 0.16 * ((u - 0.5) / 0.5);
      }
      if (u > 0.72) {
        env += breath * 0.28 * ((u - 0.72) / 0.28);
      }
      const y = baseY - Math.max(0.04, Math.min(1, env)) * plotH;
      if (i === 0) ctx.moveTo(6 + u * innerW, y);
      else ctx.lineTo(6 + u * innerW, y);
    }
    ctx.stroke();

    ctx.fillStyle = delta ? pal.secondary : pal.accent;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `FORMANT · ${throatSt >= 0 ? '+' : ''}${throatSt.toFixed(1)}st · GEN ${gender >= 0 ? '+' : ''}${Math.round(gender * 100)}%${presenceDb !== 0 ? ` · AIR ${presenceDb > 0 ? '+' : ''}${presenceDb.toFixed(1)}dB` : ''}${delta ? ' · Δ' : ''}`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'repair') {
    const deClick = Math.max(0, Math.min(1, readParam(p, ['1'], 0.5)));
    const deClip = Math.max(0, Math.min(1, readParam(p, ['3'], 0)));
    const deHum = Math.max(0, Math.min(1, readParam(p, ['6'], 0)));
    const dePlosive = Math.max(0, Math.min(1, readParam(p, ['8'], 0)));
    const hum60 = readParam(p, ['4'], 1) >= 0.5;
    const delta = readParam(p, ['11'], 0) >= 0.5;
    const stages = [
      { label: 'CLICK', val: deClick, col: pal.accent },
      { label: 'CLIP', val: deClip, col: pal.amber },
      { label: hum60 ? '60HZ' : '50HZ', val: deHum, col: pal.secondary },
      { label: 'PLOS', val: dePlosive, col: pal.primary },
    ];
    const innerW = Math.max(48, plotW - 12);
    const colW = innerW / stages.length;
    const baseY = h - 12;
    const maxH = Math.max(14, h - 30);
    stages.forEach((st, idx) => {
      const bx = 8 + idx * colW;
      const bw = Math.max(8, colW - 8);
      const bh = Math.max(2, Math.round(st.val * maxH));
      ctx.fillStyle = colorAlpha(st.col, 0.22);
      ctx.fillRect(bx, baseY - maxH, bw, maxH);
      ctx.fillStyle = st.col;
      ctx.fillRect(bx, baseY - bh, bw, bh);
      ctx.save();
      ctx.fillStyle = pal.inkSec;
      ctx.font = '600 9px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(st.label, bx + bw / 2, h - 2);
      ctx.restore();
    });
    ctx.fillStyle = delta ? pal.secondary : pal.accent;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `REPAIR · CLK ${Math.round(deClick * 100)}% · HUM ${Math.round(deHum * 100)}% · PLS ${Math.round(dePlosive * 100)}%${delta ? ' · Δ' : ''}`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'plate' || state.uiKind === 'conv') {
    const isPlate = state.uiKind === 'plate';
    const modeIdx = Math.round(readParam(p, ['0'], 0));
    const decay = isPlate
      ? Math.max(0.2, Math.min(16, readParam(p, ['2'], 2.4)))
      : Math.max(0.05, Math.min(2.5, readParam(p, ['1'], 0.85)));
    const revIr = !isPlate && readParam(p, ['9'], 0) >= 0.5;
    const innerW = Math.max(48, plotW - 12);
    const baseY = h - 10;
    const topY = 18;
    const plotH = Math.max(14, baseY - topY);
    ctx.fillStyle = colorAlpha(isPlate ? pal.amber : pal.accent, 0.16);
    ctx.beginPath();
    ctx.moveTo(6, baseY);
    for (let i = 0; i <= 48; i++) {
      const u = i / 48;
      const t = revIr ? 1 - u : u;
      const env = Math.exp(-t * (isPlate ? 18 / Math.max(0.5, decay) : 4.5 / Math.max(0.2, decay)));
      const ripple = 0.82 + 0.18 * Math.sin(u * 26);
      const y = baseY - Math.max(0.02, env * ripple) * plotH;
      ctx.lineTo(6 + u * innerW, y);
    }
    ctx.lineTo(6 + innerW, baseY);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = isPlate ? pal.amber : pal.accent;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let i = 0; i <= 48; i++) {
      const u = i / 48;
      const t = revIr ? 1 - u : u;
      const env = Math.exp(-t * (isPlate ? 18 / Math.max(0.5, decay) : 4.5 / Math.max(0.2, decay)));
      const y = baseY - Math.max(0.02, env) * plotH;
      if (i === 0) ctx.moveTo(6 + u * innerW, y);
      else ctx.lineTo(6 + u * innerW, y);
    }
    ctx.stroke();
    const plateModes = ['STEEL', 'SPRING', 'SHIMMER', 'PRESET'] as const;
    const convModes = ['CHORD', 'TAPS', 'REV', 'DISP', 'VOWEL', 'SWEEP', 'RAIN', 'ROOM', 'FILE', 'LIVE'] as const;
    ctx.fillStyle = isPlate ? pal.amber : pal.accent;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      isPlate
        ? `PLATE · ${plateModes[Math.max(0, Math.min(3, modeIdx))]} · ${decay.toFixed(1)}s`
        : `CONVOLVE · ${convModes[Math.max(0, Math.min(9, modeIdx))]} · ${decay.toFixed(2)}s${revIr ? ' · REV' : ''}`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'gate') {
    const modeIdx = Math.max(0, Math.min(2, Math.round(readParam(p, ['0'], 0))));
    const threshDb = Math.max(-72, Math.min(0, readParam(p, ['1'], -36)));
    const duck = readParam(p, ['10'], 0) >= 0.5;
    const delta = readParam(p, ['26'], 0) >= 0.5;
    const innerW = Math.max(48, plotW - 12);
    const baseY = h - 10;
    const topY = 18;
    const plotH = Math.max(14, baseY - topY);
    const threshY = baseY - ((threshDb + 72) / 72) * plotH;
    ctx.strokeStyle = colorAlpha(pal.danger, 0.65);
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(6, threshY);
    ctx.lineTo(6 + innerW, threshY);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = delta ? pal.secondary : pal.primary;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let i = 0; i < grHistory.length; i++) {
      const idx = (grHead + i) % grHistory.length;
      const depth = Math.min(1, Math.abs(grHistory[idx]) / 36);
      const x = 6 + (i / Math.max(1, grHistory.length - 1)) * innerW;
      const y = topY + depth * plotH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    const modeNames = ['GATE', 'RHYTHM', 'SPECTRAL'] as const;
    ctx.fillStyle = delta ? pal.secondary : pal.primary;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `GATE · ${modeNames[modeIdx]} · THR ${Math.round(threshDb)}dB${duck ? ' · DUCK' : ''}${delta ? ' · Δ' : ''}`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'granule') {
    const pos = Math.max(0, Math.min(1, readParam(p, ['0'], 0.15)));
    const sizeMs = Math.max(8, Math.min(500, readParam(p, ['1'], 110)));
    const density = Math.max(1, Math.min(80, readParam(p, ['2'], 16)));
    const spray = Math.max(0, Math.min(1, readParam(p, ['4'], 0.2)));
    const freeze = readParam(p, ['16'], 0) >= 0.5;
    const innerW = Math.max(48, plotW - 12);
    const grainCount = Math.min(24, Math.max(4, Math.round(density / 3)));
    for (let i = 0; i < grainCount; i++) {
      const frac = i / Math.max(1, grainCount);
      const gx = 6 + Math.max(0, Math.min(1, pos + (frac - 0.5) * (0.12 + spray * 0.75))) * innerW;
      const gw = Math.max(3, (sizeMs / 500) * 26);
      const gy = 22 + ((i * 19) % Math.max(12, h - 34));
      ctx.fillStyle = colorAlpha(freeze ? pal.accent : pal.primary, 0.24 + (i % 3) * 0.16);
      ctx.fillRect(gx - gw * 0.5, gy, gw, 5);
    }
    ctx.strokeStyle = pal.accent;
    ctx.lineWidth = 1.5;
    const headX = 6 + pos * innerW;
    ctx.beginPath();
    ctx.moveTo(headX, 18);
    ctx.lineTo(headX, h - 8);
    ctx.stroke();
    ctx.fillStyle = freeze ? pal.accent : pal.primary;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `GRANULE · ${Math.round(sizeMs)}ms · DENS ${Math.round(density)} · SPR ${Math.round(spray * 100)}%${freeze ? ' · FRZ' : ''}`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'midifx') {
    const modeIdx = Math.max(0, Math.min(6, Math.round(readParam(p, ['0'], 0))));
    const steps = Math.max(1, Math.min(32, Math.round(readParam(p, ['13'], 16))));
    const pulses = Math.max(0, Math.min(steps, Math.round(readParam(p, ['14'], 9))));
    const innerW = Math.max(48, plotW - 12);
    const cellW = innerW / steps;
    const midY = Math.round(h * 0.56);
    for (let i = 0; i < steps; i++) {
      const hit = pulses > 0 && (i * pulses) % steps < pulses;
      ctx.fillStyle = hit ? pal.primary : colorAlpha(pal.ink, 0.14);
      const bh = hit ? Math.max(12, h - 38) : 6;
      ctx.fillRect(6 + i * cellW + 1, midY - bh * 0.5, Math.max(2, cellW - 2), bh);
    }
    const modeNames = ['ARP', 'CHORD', 'SCALE', 'ACID', 'AMALGAM', 'TRIO', 'MUTATE'] as const;
    ctx.fillStyle = pal.primary;
    ctx.font = '600 10px monospace';
    drawClampedText(ctx, `MIDIFX · ${modeNames[modeIdx]} · E(${pulses},${steps})`, 6, 13, maxHeaderW);
  } else if (state.uiKind === 'shift') {
    const shiftHz = Math.max(-2000, Math.min(2000, readParam(p, ['0'], 0)));
    const fineHz = Math.max(-20, Math.min(20, readParam(p, ['1'], 0)));
    const fb = Math.max(0, Math.min(0.95, readParam(p, ['11'], 0)));
    const innerW = Math.max(48, plotW - 12);
    const midY = Math.round(h * 0.56);
    const amp = Math.max(10, h * 0.28);
    ctx.strokeStyle = pal.accent;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    const freq = 2 + Math.abs(shiftHz) / 320;
    for (let i = 0; i <= 64; i++) {
      const u = i / 64;
      const y = midY - Math.sin(u * Math.PI * 2 * freq + (shiftHz < 0 ? Math.PI : 0)) * amp * (0.65 + fb * 0.35);
      if (i === 0) ctx.moveTo(6 + u * innerW, y);
      else ctx.lineTo(6 + u * innerW, y);
    }
    ctx.stroke();
    ctx.fillStyle = pal.accent;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `SHIFT · ${shiftHz >= 0 ? '+' : ''}${shiftHz.toFixed(1)}Hz (${fineHz >= 0 ? '+' : ''}${fineHz.toFixed(1)}) · FB ${Math.round(fb * 100)}%`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'glitch') {
    const modeIdx = Math.max(0, Math.min(2, Math.round(readParam(p, ['0'], 0))));
    const xyX = Math.max(0, Math.min(1, readParam(p, ['6'], 0.5)));
    const xyY = Math.max(0, Math.min(1, readParam(p, ['7'], 0.5)));
    const prob = Math.max(0, Math.min(1, readParam(p, ['9'], 0.55)));
    const innerW = Math.max(48, plotW - 12);
    const innerH = Math.max(24, h - 26);
    const px = 6 + xyX * innerW;
    const py = 18 + (1 - xyY) * innerH;
    ctx.strokeStyle = colorAlpha(pal.secondary, 0.4);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px, 18);
    ctx.lineTo(px, 18 + innerH);
    ctx.moveTo(6, py);
    ctx.lineTo(6 + innerW, py);
    ctx.stroke();
    ctx.fillStyle = pal.secondary;
    ctx.beginPath();
    ctx.arc(px, py, 5, 0, Math.PI * 2);
    ctx.fill();
    const modes = ['SEQ', 'AUTO', 'XY'] as const;
    ctx.fillStyle = pal.secondary;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `GLITCH · ${modes[modeIdx]} · XY(${Math.round(xyX * 100)},${Math.round(xyY * 100)}) · PROB ${Math.round(prob * 100)}%`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'modal') {
    const modeIdx = Math.max(0, Math.min(2, Math.round(readParam(p, ['0'], 0))));
    const harmonic = Math.max(1, Math.min(24, readParam(p, ['3'], 1)));
    const res = Math.max(0, Math.min(0.98, readParam(p, ['7'], 0.7)));
    const innerW = Math.max(48, plotW - 12);
    const baseY = h - 10;
    const maxH = Math.max(14, h - 28);
    for (let k = 1; k <= 12; k++) {
      const ratio = Math.pow(k, 0.72 + (harmonic / 24) * 0.45);
      const u = Math.min(0.98, Math.log10(1 + ratio) / Math.log10(18));
      const x = 6 + u * innerW;
      const bh = Math.max(4, Math.round(maxH * Math.pow(res, (k - 1) * 0.25)));
      ctx.fillStyle = k % 2 === 0 ? pal.accent : pal.primary;
      ctx.fillRect(x, baseY - bh, 3, bh);
    }
    const modes = ['MATRIX', 'BANK', 'ATOMIC'] as const;
    ctx.fillStyle = pal.accent;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `MODAL · ${modes[modeIdx]} · HARM ${Math.round(harmonic)} · RES ${Math.round(res * 100)}%`,
      6,
      13,
      maxHeaderW,
    );
  } else if (state.uiKind === 'swarm') {
    const engIdx = Math.max(0, Math.min(3, Math.round(readParam(p, ['0'], 0))));
    const agents = Math.max(4, Math.min(24, Math.round(readParam(p, ['1'], 12))));
    const cohesion = Math.max(0, Math.min(1, readParam(p, ['2'], 0.5)));
    const scatter = Math.max(0, Math.min(1, readParam(p, ['3'], 0.35)));
    const freeze = readParam(p, ['20'], 0) >= 0.5;
    const cx = 6 + (plotW - 12) * 0.5;
    const cy = 18 + (h - 26) * 0.5;
    const rx = Math.max(12, (plotW - 24) * (0.15 + scatter * 0.35));
    const ry = Math.max(8, (h - 32) * (0.18 + (1 - cohesion) * 0.32));
    for (let i = 0; i < agents; i++) {
      const ang = (i / agents) * Math.PI * 2 + strobePhase * 2;
      const rScale = 0.45 + 0.55 * Math.sin(i * 2.3 + cohesion * 4);
      const ax = cx + Math.cos(ang) * rx * rScale;
      const ay = cy + Math.sin(ang) * ry * rScale;
      ctx.fillStyle = i % 3 === 0 ? pal.accent : pal.primary;
      ctx.beginPath();
      ctx.arc(ax, ay, 2.4, 0, Math.PI * 2);
      ctx.fill();
    }
    const engNames = ['FLOCK', 'WALK', 'FOLD', 'TERRAIN'] as const;
    ctx.fillStyle = freeze ? pal.accent : pal.primary;
    ctx.font = '600 10px monospace';
    drawClampedText(
      ctx,
      `SWARM · ${engNames[engIdx]} · ${agents} AGENTS · COH ${Math.round(cohesion * 100)}%${freeze ? ' · FRZ' : ''}`,
      6,
      13,
      maxHeaderW,
    );
  } else {
    const entries = Object.entries(p).slice(0, 6);
    ctx.fillStyle = pal.accent;
    ctx.font = '600 10px monospace';
    drawClampedText(ctx, state.name.toUpperCase(), 6, 13, maxHeaderW);
    const barGap = Math.max(12, Math.floor((plotW - 12) / Math.max(1, entries.length)));
    entries.forEach(([k, v], i) => {
      const norm = Math.max(0.05, Math.min(1, Math.abs(v) > 1 ? 0.5 : Math.abs(v)));
      const bx = 8 + i * barGap;
      const bh = Math.round(norm * (h - 32));
      ctx.fillStyle = colorAlpha(pal.accent, 0.35);
      ctx.fillRect(bx, h - 10 - bh, Math.max(8, barGap - 6), bh);
      ctx.fillStyle = pal.inkSec;
      ctx.font = '600 9px monospace';
      ctx.fillText(`P${k}`, bx, h - 2);
    });
  }

  drawMeters(ctx, w, h, state.inPeak, state.outPeak, pal);

  if (state.bypassed) {
    ctx.fillStyle = colorAlpha(pal.danger, 0.85);
    ctx.font = '700 11px monospace';
    drawClampedText(ctx, 'BYPASSED', 6, h - 6, maxHeaderW);
  }
}

function renderSlot(entry: NonNullable<ReturnType<typeof canvases.get>>): void {
  const { canvas, ctx, dpr, palette, state, grHistory, grHead, strobePhase } = entry;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = canvas.width / dpr;
  const h = canvas.height / dpr;
  renderPluginVisualizer(ctx, w, h, state, grHistory, grHead, palette, strobePhase);
}

const isWorkerContext =
  typeof self !== 'undefined' &&
  typeof window === 'undefined' &&
  typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function';

if (isWorkerContext) {
  let sharedPalette: TokenPalette = readPluginPalette();

  self.onmessage = (ev: MessageEvent) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'theme' && msg.palette && typeof msg.palette === 'object') {
      sharedPalette = readPluginPalette(msg.palette as Partial<TokenPalette>);
      for (const entry of canvases.values()) {
        entry.palette = sharedPalette;
        renderSlot(entry);
      }
      return;
    }

    if (msg.type === 'mount' && msg.canvas instanceof OffscreenCanvas) {
      const ctx = msg.canvas.getContext('2d');
      if (!ctx) return;
      const entryPalette =
        msg.palette && typeof msg.palette === 'object'
          ? readPluginPalette(msg.palette as Partial<TokenPalette>)
          : sharedPalette;
      if (msg.palette && typeof msg.palette === 'object') {
        sharedPalette = entryPalette;
      }
      const entry = {
        canvas: msg.canvas,
        ctx,
        dpr: Math.max(1, Math.min(2, Number(msg.dpr) || 1)),
        palette: entryPalette,
        state: {
          uiKind: (msg.uiKind || 'generic') as PluginUiKind,
          name: msg.name || 'Plugin',
          params: { ...(msg.params || {}) },
          inPeak: 0,
          outPeak: 0,
          grDb: 0,
          bypassed: false,
        },
        grHistory: new Float32Array(64),
        grHead: 0,
        strobePhase: 0,
      };
      canvases.set(msg.instanceId, entry);
      renderSlot(entry);
    } else if (msg.type === 'refresh') {
      const entry = canvases.get(msg.instanceId);
      if (!entry) return;
      if (msg.palette && typeof msg.palette === 'object') {
        entry.palette = readPluginPalette(msg.palette as Partial<TokenPalette>);
        sharedPalette = entry.palette;
      }
      if (msg.uiKind) entry.state.uiKind = msg.uiKind as PluginUiKind;
      if (msg.name) entry.state.name = msg.name;
      if (msg.params && typeof msg.params === 'object') {
        entry.state.params = { ...entry.state.params, ...msg.params };
      }
      renderSlot(entry);
    } else if (msg.type === 'param') {
      const entry = canvases.get(msg.instanceId);
      if (!entry) return;
      entry.state.params[String(msg.paramId)] = Number(msg.value);
      renderSlot(entry);
    } else if (msg.type === 'telemetry') {
      const entry = canvases.get(msg.instanceId);
      if (!entry) return;
      entry.state.inPeak = Number(msg.inPeak) || 0;
      entry.state.outPeak = Number(msg.outPeak) || 0;
      entry.state.grDb = Number(msg.grDb) || 0;
      entry.state.bypassed = Boolean(msg.bypassed);
      if (typeof msg.strobe === 'number' && Number.isFinite(msg.strobe)) {
        entry.state.strobe = msg.strobe;
        entry.strobePhase = msg.strobe;
      }
      if (Array.isArray(msg.erbDelta)) {
        entry.state.erbDelta = msg.erbDelta;
      } else if (ArrayBuffer.isView(msg.erbDelta)) {
        entry.state.erbDelta = Array.from(msg.erbDelta as Float32Array);
      } else if (entry.state.uiKind === 'sculptor' && msg.params && typeof msg.params === 'object') {
        let foundErb = false;
        const bands = new Array<number>(32).fill(0);
        for (let b = 0; b < 32; b++) {
          const val = (msg.params as Record<string, unknown>)[String(100 + b)];
          if (typeof val === 'number' && Number.isFinite(val)) {
            bands[b] = val;
            foundErb = true;
          }
        }
        if (foundErb) {
          entry.state.erbDelta = bands;
        }
      }
      if (Array.isArray(msg.vocoderBands)) {
        entry.state.vocoderBands = msg.vocoderBands;
      } else if (ArrayBuffer.isView(msg.vocoderBands)) {
        entry.state.vocoderBands = Array.from(msg.vocoderBands as Float32Array);
      } else if (entry.state.uiKind === 'vocoder' && msg.params && typeof msg.params === 'object') {
        let foundVoc = false;
        const bands = new Array<number>(24).fill(0);
        for (let b = 0; b < 24; b++) {
          const val = (msg.params as Record<string, unknown>)[String(100 + b)];
          if (typeof val === 'number' && Number.isFinite(val)) {
            bands[b] = val;
            foundVoc = true;
          }
        }
        if (foundVoc) {
          entry.state.vocoderBands = bands;
        }
      }
      entry.grHistory[entry.grHead] = entry.state.grDb;
      entry.grHead = (entry.grHead + 1) % entry.grHistory.length;
      if (entry.state.uiKind === 'tuner' && typeof msg.strobe !== 'number') {
        const cents = readParam(entry.state.params, ['3', 'cents'], 0);
        const conf = readParam(entry.state.params, ['4', 'confidence'], 0);
        if (conf >= 0.35 && Math.abs(cents) > 2.5) {
          entry.strobePhase = (entry.strobePhase + cents * 0.0045) % 1;
        }
      }
      renderSlot(entry);
    } else if (msg.type === 'unmount') {
      canvases.delete(msg.instanceId);
    }
  };
}
