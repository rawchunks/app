/**
 * Dedicated OffscreenCanvas UI Worker for WebCLAP Plugins (`pluginui.ts`)
 * Renders live 60fps mathematical DSP transfer curves, decay envelopes, wavefolder
 * transfer shapes, gain-reduction histories, and stereo peak meters off the main thread.
 */

export interface PluginUiState {
  uiKind: 'tape' | 'hall' | 'fold' | 'glue' | 'generic';
  name: string;
  params: Record<string, number>;
  inPeak: number;
  outPeak: number;
  grDb: number;
  bypassed: boolean;
}

const canvases = new Map<
  string,
  {
    canvas: OffscreenCanvas;
    ctx: OffscreenCanvasRenderingContext2D;
    dpr: number;
    state: PluginUiState;
    grHistory: Float32Array;
    grHead: number;
  }
>();

function drawGrid(ctx: OffscreenCanvasRenderingContext2D, w: number, h: number): void {
  ctx.fillStyle = '#070b0e';
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = 'rgba(0, 255, 65, 0.1)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 1; i < 4; i++) {
    const y = Math.round((h * i) / 4) + 0.5;
    ctx.moveTo(0, y);
    ctx.lineTo(w - 34, y);
  }
  for (let i = 1; i < 6; i++) {
    const x = Math.round(((w - 34) * i) / 6) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
  }
  ctx.stroke();
}

function drawMeters(
  ctx: OffscreenCanvasRenderingContext2D,
  w: number,
  h: number,
  inPeak: number,
  outPeak: number,
): void {
  const mx = w - 28;
  const barW = 8;
  const top = 10;
  const barH = h - 22;

  const drawBar = (x: number, peak: number, color: string, label: string) => {
    ctx.fillStyle = '#111a1e';
    ctx.fillRect(x, top, barW, barH);
    const db = 20 * Math.log10(Math.max(1e-4, peak));
    const norm = Math.max(0, Math.min(1, (db + 48) / 48));
    const fillH = Math.round(norm * barH);
    ctx.fillStyle = peak > 0.98 ? '#ff2a6d' : color;
    ctx.fillRect(x, top + barH - fillH, barW, fillH);
    ctx.fillStyle = '#8aa39a';
    ctx.font = '600 9px monospace';
    ctx.fillText(label, x - 1, h - 2);
  };

  drawBar(mx, inPeak, '#00ccff', 'IN');
  drawBar(mx + 12, outPeak, '#00ff41', 'OU');
}

function renderSlot(entry: NonNullable<ReturnType<typeof canvases.get>>): void {
  const { canvas, ctx, dpr, state, grHistory } = entry;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = canvas.width / dpr;
  const h = canvas.height / dpr;
  const plotW = w - 36;
  const p = state.params;

  drawGrid(ctx, w, h);

  if (state.uiKind === 'tape') {
    const drive = p['0'] ?? 0.35;
    const bias = p['1'] ?? 0.15;
    const driveG = 1 + drive * 6.5;
    const normG = 1 / (1 + drive * 2.2);
    const biasOff = bias * 0.22;

    // Draw hysteresis loop (forward & reverse branches)
    ctx.lineWidth = 1.8;
    for (const dir of [-1, 1]) {
      ctx.strokeStyle = dir === 1 ? '#00ff41' : 'rgba(0, 204, 255, 0.72)';
      ctx.beginPath();
      let m = 0;
      for (let px = 0; px <= plotW; px++) {
        const t = dir === 1 ? px / plotW : 1 - px / plotW;
        const x = t * 2 - 1;
        const hField = x * driveG + biasOff + (0.14 + drive * 0.18) * m;
        m += 0.42 * (Math.tanh(hField) - m);
        const yVal = Math.max(-1, Math.min(1, m * normG * 1.4));
        const cx = t * plotW;
        const cy = h * 0.5 - yVal * (h * 0.42);
        if (px === 0) ctx.moveTo(cx, cy);
        else ctx.lineTo(cx, cy);
      }
      ctx.stroke();
    }
    ctx.fillStyle = '#00ff41';
    ctx.font = '600 10px monospace';
    ctx.fillText(`HYSTERESIS · DRV ${(drive * 100).toFixed(0)}% · BIAS ${bias.toFixed(2)}`, 6, 13);
  } else if (state.uiKind === 'hall') {
    const decay = p['0'] ?? 2.8;
    const dampHz = p['2'] ?? 6800;
    const preMs = p['3'] ?? 18;
    const preX = Math.min(plotW * 0.28, (preMs / 120) * plotW * 0.28);

    // Draw RT60 broadband & HF-damped decay envelopes
    ctx.fillStyle = 'rgba(0, 204, 255, 0.16)';
    ctx.beginPath();
    ctx.moveTo(preX, h - 10);
    for (let x = preX; x <= plotW; x++) {
      const tSec = ((x - preX) / Math.max(1, plotW - preX)) * 6.0;
      const amp = Math.pow(10, (-3 * tSec) / Math.max(0.3, decay));
      const y = h - 10 - amp * (h - 26);
      ctx.lineTo(x, y);
    }
    ctx.lineTo(plotW, h - 10);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = '#00ccff';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let x = preX; x <= plotW; x++) {
      const tSec = ((x - preX) / Math.max(1, plotW - preX)) * 6.0;
      const amp = Math.pow(10, (-3 * tSec) / Math.max(0.3, decay));
      const y = h - 10 - amp * (h - 26);
      if (x === preX) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // HF damped contour
    const hfScale = 0.35 + ((dampHz - 1200) / 14800) * 0.65;
    ctx.strokeStyle = '#ff00a0';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let x = preX; x <= plotW; x++) {
      const tSec = ((x - preX) / Math.max(1, plotW - preX)) * 6.0;
      const amp = Math.pow(10, (-3 * tSec) / Math.max(0.2, decay * hfScale));
      const y = h - 10 - amp * (h - 26);
      if (x === preX) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    ctx.fillStyle = '#00ccff';
    ctx.font = '600 10px monospace';
    ctx.fillText(`16-FDN HALL · RT60 ${decay.toFixed(1)}s · DAMP ${(dampHz / 1000).toFixed(1)}kHz`, 6, 13);
  } else if (state.uiKind === 'fold') {
    const folds = p['0'] ?? 2.2;
    const sym = p['1'] ?? 0;
    const gain = folds * Math.PI * 0.5;
    const symOff = sym * 0.85;

    ctx.strokeStyle = '#ffb700';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    for (let px = 0; px <= plotW; px++) {
      const x = (px / plotW) * 2 - 1;
      const yVal = Math.sin(x * gain + symOff);
      const cy = h * 0.5 - yVal * (h * 0.38);
      if (px === 0) ctx.moveTo(px, cy);
      else ctx.lineTo(px, cy);
    }
    ctx.stroke();

    ctx.fillStyle = '#ffb700';
    ctx.font = '600 10px monospace';
    ctx.fillText(`ADAA WAVEFOLD · ${folds.toFixed(1)}x · SYM ${sym.toFixed(2)}`, 6, 13);
  } else if (state.uiKind === 'glue') {
    const thresh = p['0'] ?? -14;
    const ratio = p['1'] ?? 4;

    // Left half: compression transfer curve; Right half: live GR trace
    const splitX = Math.round(plotW * 0.42);
    ctx.strokeStyle = '#253830';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(4, h - 8);
    ctx.lineTo(splitX - 6, 16);
    ctx.stroke();

    ctx.strokeStyle = '#00ff41';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    const slope = 1 - 1 / Math.max(1.01, ratio);
    for (let i = 0; i <= 48; i++) {
      const inDb = -48 + i;
      const over = inDb - thresh;
      const gr = over <= -3 ? 0 : over < 3 ? (-slope * (over + 3) * (over + 3)) / 12 : -slope * over;
      const outDb = Math.max(-48, Math.min(0, inDb + gr));
      const cx = 4 + ((inDb + 48) / 48) * (splitX - 10);
      const cy = h - 8 - ((outDb + 48) / 48) * (h - 24);
      if (i === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    }
    ctx.stroke();

    // Right half: scrolling live GR history
    ctx.strokeStyle = '#ff00a0';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    const traceW = plotW - splitX - 4;
    for (let i = 0; i < grHistory.length; i++) {
      const idx = (entry.grHead + i) % grHistory.length;
      const grNorm = Math.min(1, Math.abs(grHistory[idx]) / 18);
      const cx = splitX + 4 + (i / (grHistory.length - 1)) * traceW;
      const cy = 18 + grNorm * (h - 28);
      if (i === 0) ctx.moveTo(cx, cy);
      else ctx.lineTo(cx, cy);
    }
    ctx.stroke();

    ctx.fillStyle = '#00ff41';
    ctx.font = '600 10px monospace';
    ctx.fillText(`GLUE · THR ${thresh.toFixed(0)}dB · ${ratio.toFixed(1)}:1 · GR ${state.grDb.toFixed(1)}dB`, 6, 13);
  } else {
    // Generic real CLAP plugin visualizer: active param bars + live I/O level
    const entries = Object.entries(p).slice(0, 6);
    ctx.fillStyle = '#00ccff';
    ctx.font = '600 10px monospace';
    ctx.fillText(`${state.name.toUpperCase()} · CLAP 1.2 C-ABI`, 6, 13);
    const barGap = Math.max(12, Math.floor((plotW - 12) / Math.max(1, entries.length)));
    entries.forEach(([k, v], i) => {
      const norm = Math.max(0.05, Math.min(1, Math.abs(v) > 1 ? 0.5 : Math.abs(v)));
      const bx = 8 + i * barGap;
      const bh = Math.round(norm * (h - 32));
      ctx.fillStyle = 'rgba(0, 204, 255, 0.35)';
      ctx.fillRect(bx, h - 10 - bh, Math.max(8, barGap - 6), bh);
      ctx.fillStyle = '#9db5ab';
      ctx.font = '600 9px monospace';
      ctx.fillText(`P${k}`, bx, h - 2);
    });
  }

  drawMeters(ctx, w, h, state.inPeak, state.outPeak);

  if (state.bypassed) {
    ctx.fillStyle = 'rgba(255, 42, 109, 0.85)';
    ctx.font = '700 11px monospace';
    ctx.fillText('WATCHDOG BYPASS', 6, h - 6);
  }
}

self.onmessage = (ev: MessageEvent) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'mount' && msg.canvas instanceof OffscreenCanvas) {
    const ctx = msg.canvas.getContext('2d');
    if (!ctx) return;
    const entry = {
      canvas: msg.canvas,
      ctx,
      dpr: Math.max(1, Math.min(2, Number(msg.dpr) || 1)),
      state: {
        uiKind: msg.uiKind || 'generic',
        name: msg.name || 'WCLAP',
        params: { ...(msg.params || {}) },
        inPeak: 0,
        outPeak: 0,
        grDb: 0,
        bypassed: false,
      },
      grHistory: new Float32Array(64),
      grHead: 0,
    };
    canvases.set(msg.instanceId, entry);
    renderSlot(entry);
  } else if (msg.type === 'refresh') {
    const entry = canvases.get(msg.instanceId);
    if (!entry) return;
    if (msg.uiKind) entry.state.uiKind = msg.uiKind;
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
    entry.grHistory[entry.grHead] = entry.state.grDb;
    entry.grHead = (entry.grHead + 1) % entry.grHistory.length;
    renderSlot(entry);
  } else if (msg.type === 'unmount') {
    canvases.delete(msg.instanceId);
  }
};
