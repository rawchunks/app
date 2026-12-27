import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookmarkPlus, ChevronLeft, ChevronRight, Play, Plus, Search, Square, Upload } from 'lucide-react';
import { dawEngine } from '@/lib/daw/engine';
import { extractAcousticEmbedding } from '@/lib/daw/neural';
import { useDawStore } from '@/lib/daw/store';
import { addScopedDevice, updateScopedDeviceParams } from '@/lib/daw/store/scope';
import type { DAWTrack, DeviceKind } from '@/lib/daw/types';
import { wclapHost } from '@/lib/daw/wclap';
import { Tooltip } from '@/components/ui/tooltip';
import { ensureMasterChainDevices } from './chain';

interface ChainPresetDevice {
  kind: DeviceKind;
  name?: string;
  pluginId?: string;
  stateBase64?: string;
  enabled?: boolean;
  bypassed?: boolean;
  params: Record<string, number | string | boolean>;
}

interface ChainPreset {
  id: string;
  name: string;
  category: 'Vocal' | 'Drums' | 'Mix Bus' | 'Synth' | 'User';
  summary: string;
  devices: readonly ChainPresetDevice[];
}

interface SampleEntry {
  id: string;
  name: string;
  url: string;
  duration: number;
  buffer: AudioBuffer | null;
  vector: Float32Array | readonly number[] | null;
  sourceLabel: string;
}

export const CHAIN_PRESETS_STORAGE_KEY = 'chainPresets';

const BUILTIN_PRESETS: readonly ChainPreset[] = [
  {
    id: 'vocal-air',
    name: 'Vocal Air & Glue',
    category: 'Vocal',
    summary: 'HPF + gentle compression + silky top-end exciter',
    devices: [
      { kind: 'eq', params: { hpfHz: 95, b5Gain: 1.8, b8Gain: 2.2 } },
      { kind: 'comp', params: { mode: 'opto', threshold: -20, ratio: 3.0, attackMs: 14, releaseMs: 140, makeupDb: 2.0, mix: 0.85 } },
      { kind: 'exciter', params: { cutoffHz: 8200, drive: 0.32, airMix: 0.36, sibilanceGuard: 0.8, shelfDb: 1.5, wet: 0.75 } },
    ],
  },
  {
    id: 'drum-punch',
    name: 'Drum Bus Punch',
    category: 'Drums',
    summary: 'Parallel VCA snap with subtle tape saturation',
    devices: [
      { kind: 'comp', params: { mode: 'vca', threshold: -16, ratio: 4.0, attackMs: 22, releaseMs: 90, makeupDb: 1.5, mix: 0.65 } },
      { kind: 'saturator', params: { mode: 'tape', drive: 0.32, tone: 0.55, wet: 0.6 } },
    ],
  },
  {
    id: 'warm-bus',
    name: 'Warm Mix Bus',
    category: 'Mix Bus',
    summary: 'Slow bus glue + harmonic sheen + clean ceiling',
    devices: [
      { kind: 'comp', params: { mode: 'bus', threshold: -14, ratio: 2.0, attackMs: 30, releaseMs: 160, makeupDb: 1.0, mix: 0.8 } },
      { kind: 'exciter', params: { cutoffHz: 9000, drive: 0.25, airMix: 0.25, sibilanceGuard: 0.75, shelfDb: 1.0, wet: 0.65 } },
      { kind: 'limiter', params: { ceilingDb: -1.0, driveDb: 1.5, releaseMs: 110, lookaheadMs: 2.0 } },
    ],
  },
  {
    id: 'wide-synth',
    name: 'Wide Pad Space',
    category: 'Synth',
    summary: 'Lush hall tail + stereo tempo echoes',
    devices: [
      { kind: 'delay', params: { division: '1/8', feedback: 0.34, pingPong: true, filterHz: 5200, wet: 0.22 } },
      { kind: 'reverb', params: { decay: 2.8, predelayMs: 24, damping: 0.42, size: 0.72, width: 1.0, wet: 0.32 } },
    ],
  },
];

function loadSavedPresets(): ChainPreset[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(CHAIN_PRESETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ChainPreset[]) : [];
  } catch (err) {
    console.warn('[Browser] failed to read saved chain presets:', err);
    return [];
  }
}

function saveUserPresets(presets: readonly ChainPreset[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(CHAIN_PRESETS_STORAGE_KEY, JSON.stringify(presets));
  } catch (err) {
    console.warn('[Browser] failed to save chain presets:', err);
  }
}

function cosineSimilarity(
  a: ArrayLike<number> | null,
  b: ArrayLike<number> | null,
): number {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  if (magA <= 1e-12 || magB <= 1e-12) return 0;
  return Math.max(0, Math.min(1, (dot / (Math.sqrt(magA) * Math.sqrt(magB)) + 1) * 0.5));
}

const PRESET_CATEGORIES = ['ALL', 'VOCAL', 'DRUMS', 'MIX BUS', 'SYNTH', 'USER'] as const;

function formatSampleDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0.0s';
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.floor(sec % 60);
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

export interface BrowserProps {
  mode: 'presets' | 'samples';
  track: DAWTrack;
  compact?: boolean;
  onApplied?: () => void;
}

export const Browser: React.FC<BrowserProps> = ({ mode, track, compact = false, onApplied }) => {
  const tracks = useDawStore((s) => s.tracks);
  const addClip = useDawStore((s) => s.addClip);
  const pushHistory = useDawStore((s) => s.pushHistory);

  const [userPresets, setUserPresets] = useState<ChainPreset[]>(() => loadSavedPresets());
  const [presetCat, setPresetCat] = useState<string>('ALL');
  const [localSamples, setLocalSamples] = useState<SampleEntry[]>([]);
  const [anchorSampleId, setAnchorSampleId] = useState<string | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [embeddingRev, setEmbeddingRev] = useState(0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewCtxRef = useRef<AudioContext | null>(null);
  const previewSrcRef = useRef<AudioBufferSourceNode | null>(null);
  const embeddingCacheRef = useRef<Map<string, Float32Array>>(new Map());
  const embeddingInFlightRef = useRef<Set<string>>(new Set());
  const createdObjectUrlsRef = useRef<Set<string>>(new Set());

  const stopAudition = useCallback(() => {
    if (previewSrcRef.current) {
      try {
        previewSrcRef.current.stop();
      } catch (err) {
        console.warn('[Browser] audition stop warning:', err);
      }
      previewSrcRef.current = null;
    }
    setPlayingId(null);
  }, []);

  useEffect(() => {
    return () => {
      stopAudition();
      if (previewCtxRef.current) {
        void previewCtxRef.current.close().catch((err) => {
          console.warn('[Browser] preview AudioContext close failed:', err);
        });
        previewCtxRef.current = null;
      }
      const activeClipUrls = new Set<string>();
      for (const t of useDawStore.getState().tracks) {
        for (const c of t.clips) {
          if (c.url) activeClipUrls.add(c.url);
        }
      }
      for (const url of createdObjectUrlsRef.current) {
        if (!activeClipUrls.has(url)) {
          URL.revokeObjectURL(url);
        }
      }
      createdObjectUrlsRef.current.clear();
    };
  }, [stopAudition]);

  const allPresets = useMemo(
    () => [...BUILTIN_PRESETS, ...userPresets],
    [userPresets],
  );

  const filteredPresets = useMemo(
    () =>
      presetCat === 'ALL'
        ? allPresets
        : allPresets.filter((p) => p.category.toUpperCase() === presetCat),
    [allPresets, presetCat],
  );

  const handleApplyPreset = useCallback(
    (preset: ChainPreset) => {
      pushHistory();
      if (track.id === 'master') {
        const ensured = ensureMasterChainDevices(useDawStore.getState().tracks);
        if (ensured.changed) {
          useDawStore.setState((s) => ({
            tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, devices: ensured.devices } : t)),
          }));
          dawEngine.updateTrackDevices('master', ensured.devices);
        }
      }
      let hasWclapDevice = false;
      for (const spec of preset.devices) {
        if (spec.kind === 'wclap') hasWclapDevice = true;
        const latest = useDawStore.getState().tracks.find((t) => t.id === track.id);
        const existing = (latest?.devices ?? []).find((d) =>
          spec.kind === 'wclap' && spec.pluginId
            ? d.kind === 'wclap' && d.pluginId === spec.pluginId
            : d.kind === spec.kind,
        );
        const metaPatch = {
          ...(spec.name ? { name: spec.name } : {}),
          ...(spec.pluginId ? { pluginId: spec.pluginId } : {}),
          ...(spec.stateBase64 !== undefined ? { stateBase64: spec.stateBase64 } : {}),
          ...(spec.enabled !== undefined ? { enabled: spec.enabled } : {}),
          ...(spec.bypassed !== undefined ? { bypassed: spec.bypassed } : {}),
        };
        if (existing) {
          updateScopedDeviceParams(track.id, existing.id, { ...spec.params }, metaPatch);
        } else {
          const added = addScopedDevice(track.id, spec.kind, preset.name);
          if (added) {
            updateScopedDeviceParams(track.id, added.id, { ...spec.params }, metaPatch);
          }
        }
      }
      if (hasWclapDevice) {
        const nextState = useDawStore.getState();
        void wclapHost
          .hydrateTracks(nextState.tracks, nextState.auxReturns, nextState.auxBuses)
          .catch((err) => {
            console.warn('[Browser] wclap preset hydration failed:', err);
          });
      }
      onApplied?.();
    },
    [onApplied, pushHistory, track.id],
  );

  const handleSaveCurrentPreset = useCallback(() => {
    const devs = track.devices ?? [];
    if (devs.length === 0) return;
    const nextPreset: ChainPreset = {
      id: `user-${Date.now().toString(36)}`,
      name: `${track.name} Chain`,
      category: 'User',
      summary: `${devs.length} device${devs.length === 1 ? '' : 's'} saved from ${track.name}`,
      devices: devs.map((d) => ({
        kind: d.kind,
        name: d.name,
        ...(d.pluginId ? { pluginId: d.pluginId } : {}),
        ...(d.stateBase64 ? { stateBase64: d.stateBase64 } : {}),
        enabled: d.enabled,
        bypassed: d.bypassed,
        params: { ...d.params },
      })),
    };
    const nextList = [nextPreset, ...userPresets].slice(0, 16);
    setUserPresets(nextList);
    saveUserPresets(nextList);
  }, [track.devices, track.name, userPresets]);

  const clipSources = useMemo(() => {
    const list: Array<{
      id: string;
      cacheKey: string;
      name: string;
      url: string;
      duration: number;
      buffer: AudioBuffer | null;
      sourceLabel: string;
    }> = [];
    for (const t of tracks) {
      for (const c of t.clips) {
        const id = `${t.id}:${c.id}`;
        const buf = c.buffer ?? dawEngine.getClipAudioBuffer(t.id, c.id) ?? null;
        const cacheKey = `${id}:${c.url || ''}:${buf ? `${buf.length}@${buf.sampleRate}` : '0'}`;
        list.push({
          id,
          cacheKey,
          name: c.name || t.name,
          url: c.url,
          duration: buf?.duration ?? c.duration ?? 0,
          buffer: buf,
          sourceLabel: t.name,
        });
      }
    }
    return list;
  }, [tracks]);

  useEffect(() => {
    let cancelled = false;
    const missing = clipSources.filter(
      (item) =>
        item.buffer &&
        !embeddingCacheRef.current.has(item.cacheKey) &&
        !embeddingInFlightRef.current.has(item.cacheKey),
    );
    if (missing.length === 0) return;

    const scheduleIdle = (fn: () => void): (() => void) => {
      if (typeof window !== 'undefined' && typeof (window as Window & { requestIdleCallback?: (cb: () => void) => number }).requestIdleCallback === 'function') {
        const win = window as Window & {
          requestIdleCallback: (cb: () => void) => number;
          cancelIdleCallback?: (id: number) => void;
        };
        const handle = win.requestIdleCallback(fn);
        return () => win.cancelIdleCallback?.(handle);
      }
      const timer = setTimeout(fn, 0);
      return () => clearTimeout(timer);
    };

    const cancelIdle = scheduleIdle(() => {
      if (cancelled) return;
      void (async () => {
        for (const item of missing) {
          if (cancelled || !item.buffer) break;
          if (embeddingCacheRef.current.has(item.cacheKey) || embeddingInFlightRef.current.has(item.cacheKey)) {
            continue;
          }
          embeddingInFlightRef.current.add(item.cacheKey);
          try {
            const vec = await extractAcousticEmbedding(item.buffer);
            if (!cancelled && vec.length > 0) {
              embeddingCacheRef.current.set(item.cacheKey, new Float32Array(vec));
              setEmbeddingRev((r) => r + 1);
            }
          } catch (err) {
            console.warn(`[Browser] async acoustic embedding failed for ${item.name}:`, err);
          } finally {
            embeddingInFlightRef.current.delete(item.cacheKey);
          }
        }
      })();
    });

    return () => {
      cancelled = true;
      cancelIdle();
    };
  }, [clipSources]);

  const projectSamples = useMemo<SampleEntry[]>(() => {
    void embeddingRev;
    const entries: SampleEntry[] = clipSources.map((item) => ({
      id: item.id,
      name: item.name,
      url: item.url,
      duration: item.duration,
      buffer: item.buffer,
      vector: embeddingCacheRef.current.get(item.cacheKey) ?? null,
      sourceLabel: item.sourceLabel,
    }));
    return [...localSamples, ...entries];
  }, [clipSources, localSamples, embeddingRev]);

  const rankedSamples = useMemo(() => {
    const anchor = anchorSampleId
      ? projectSamples.find((s) => s.id === anchorSampleId) ?? null
      : null;
    if (!anchor?.vector) {
      return projectSamples.map((entry) => ({ entry, similarity: null as number | null }));
    }
    return projectSamples
      .map((entry) => ({
        entry,
        similarity:
          entry.id === anchor.id
            ? 1
            : entry.vector
              ? cosineSimilarity(anchor.vector, entry.vector)
              : 0,
      }))
      .sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0));
  }, [anchorSampleId, projectSamples]);

  const handleUploadSamples = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    const added: SampleEntry[] = [];
    try {
      for (const file of files) {
        try {
          const ab = await file.arrayBuffer();
          const decoded = await ctx.decodeAudioData(ab.slice(0));
          const vector = await extractAcousticEmbedding(decoded);
          const url = URL.createObjectURL(file);
          createdObjectUrlsRef.current.add(url);
          added.push({
            id: `local-${Date.now().toString(36)}-${added.length}`,
            name: file.name,
            url,
            duration: decoded.duration,
            buffer: decoded,
            vector,
            sourceLabel: 'Local',
          });
        } catch (err) {
          console.warn(`[Browser] sample decode failed for ${file.name}:`, err);
        }
      }
    } finally {
      await ctx.close().catch((err) => console.warn('[Browser] decode ctx close failed:', err));
    }

    if (added.length > 0) {
      setLocalSamples((prev) => [...added, ...prev]);
      setAnchorSampleId(added[0].id);
    }
  }, []);

  const handleAudition = useCallback(
    (entry: SampleEntry) => {
      if (playingId === entry.id) {
        stopAudition();
        return;
      }
      stopAudition();
      if (!entry.buffer) return;
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!previewCtxRef.current || previewCtxRef.current.state === 'closed') {
          previewCtxRef.current = new AudioCtx();
        }
        const ctx = previewCtxRef.current;
        if (ctx.state === 'suspended') {
          void ctx.resume().catch((err) => console.warn('[Browser] audition resume failed:', err));
        }
        const src = ctx.createBufferSource();
        src.buffer = entry.buffer;
        src.connect(ctx.destination);
        src.onended = () => {
          setPlayingId((cur) => (cur === entry.id ? null : cur));
        };
        src.start(0);
        previewSrcRef.current = src;
        setPlayingId(entry.id);
      } catch (err) {
        console.warn('[Browser] sample audition failed:', err);
      }
    },
    [playingId, stopAudition],
  );

  const handleDropSample = useCallback(
    (entry: SampleEntry) => {
      if (!entry.url) return;
      pushHistory();
      const targetId = track.id === 'master' ? (tracks.find((t) => t.id !== 'master')?.id ?? 'master') : track.id;
      const playhead = useDawStore.getState().playhead || 0;
      const clipId = `clip-br-${Date.now().toString(36)}`;
      addClip(targetId, {
        id: clipId,
        name: entry.name,
        url: entry.url,
        startTime: playhead,
        duration: Math.max(0.5, entry.duration || 4),
        offset: 0,
        ...(entry.buffer ? { buffer: entry.buffer } : {}),
      });
      if (entry.url) {
        void dawEngine
          .loadClip(targetId, clipId, entry.url, playhead, 0, Math.max(0.5, entry.duration || 4))
          .catch((err) => console.warn('[Browser] drop clip load failed:', err));
      }
      onApplied?.();
    },
    [addClip, onApplied, pushHistory, track.id, tracks],
  );

  const perPage = compact ? 3 : 4;
  const activeItemsCount = mode === 'presets' ? filteredPresets.length : rankedSamples.length;
  const pageCount = Math.max(1, Math.ceil(activeItemsCount / perPage));
  const safePage = Math.max(0, Math.min(page, pageCount - 1));
  const canSaveChain = (track.devices ?? []).length > 0;

  if (mode === 'presets') {
    const visiblePresets = filteredPresets.slice(safePage * perPage, (safePage + 1) * perPage);
    return (
      <div className="wb-browser-wrap wb-dev-body" role="region" aria-label="Preset Browser">
        <div className={`wb-browser-bar ${compact ? 'wb-dev-subbar-nowrap' : ''}`}>
          {compact ? (
            <select
              className="wb-mini-select wb-shelf-m-select"
              aria-label="Filter preset category"
              value={presetCat}
              onChange={(e) => {
                setPresetCat(e.target.value);
                setPage(0);
              }}
            >
              {PRESET_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
          ) : (
            <div className="wb-browser-tabs-left wb-shelf-cat-bar" role="tablist" aria-label="Preset categories">
              {PRESET_CATEGORIES.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  role="tab"
                  aria-selected={presetCat === cat}
                  className={`wb-preset-pill ${presetCat === cat ? 'active' : ''}`}
                  onClick={() => {
                    setPresetCat(cat);
                    setPage(0);
                  }}
                >
                  {cat}
                </button>
              ))}
            </div>
          )}

          <div className="wb-browser-actions">
            {pageCount > 1 && (
              <div className="wb-pager-inline">
                <Tooltip title="Previous Presets Page">
                  <button
                    type="button"
                    className="wb-chain-page-btn"
                    disabled={safePage === 0}
                    aria-label="Previous presets page"
                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                  >
                    <ChevronLeft size={10} />
                  </button>
                </Tooltip>
                <span className="wb-pager-txt">
                  {safePage + 1}/{pageCount}
                </span>
                <Tooltip title="Next Presets Page">
                  <button
                    type="button"
                    className="wb-chain-page-btn"
                    disabled={safePage >= pageCount - 1}
                    aria-label="Next presets page"
                    onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                  >
                    <ChevronRight size={10} />
                  </button>
                </Tooltip>
              </div>
            )}
            <Tooltip title="Save Current FX Chain" description="Store this track's active effect chain as a reusable preset">
              <button
                type="button"
                className="wb-btn-xs is-cyan"
                disabled={!canSaveChain}
                onClick={handleSaveCurrentPreset}
              >
                <BookmarkPlus size={10} aria-hidden="true" />
                <span>SAVE</span>
              </button>
            </Tooltip>
          </div>
        </div>

        {visiblePresets.length === 0 ? (
          <div className="wb-browser-empty">
            <span className="wb-browser-empty-title">No saved chain presets yet</span>
            <span className="wb-browser-empty-sub">
              Build a track effect chain and tap SAVE to recall it on any channel.
            </span>
          </div>
        ) : (
          <div className={`wb-browser-list wb-preset-grid ${compact ? 'is-compact' : ''}`}>
            {visiblePresets.map((preset) => (
              <Tooltip
                key={preset.id}
                title={`Apply ${preset.name}`}
                description={preset.summary}
                className="wb-tip"
              >
                <button
                  type="button"
                  className="wb-preset-card"
                  onClick={() => handleApplyPreset(preset)}
                >
                  <div className="wb-preset-card-head">
                    <span className="wb-preset-name">{preset.name}</span>
                    <span className="wb-preset-badge">
                      {preset.category.toUpperCase()} · {preset.devices.length} FX
                    </span>
                  </div>
                  <span className="wb-preset-desc">{preset.summary}</span>
                </button>
              </Tooltip>
            ))}
          </div>
        )}
      </div>
    );
  }

  const visibleSamples = rankedSamples.slice(safePage * perPage, (safePage + 1) * perPage);

  return (
    <div className="wb-browser-wrap wb-dev-body" role="region" aria-label="Sample Browser">
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*"
        multiple
        className="wb-hidden-input"
        aria-label="Import local samples"
        onChange={handleUploadSamples}
      />

      <div className="wb-browser-bar">
        <div className="wb-browser-tabs-left">
          <Tooltip title="Import Audio Samples" description="Load local audio files to audition, match, and drop onto tracks">
            <button
              type="button"
              className="wb-btn-xs is-green"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={10} aria-hidden="true" />
              <span>ADD SAMPLES</span>
            </button>
          </Tooltip>

          {anchorSampleId && (
            <button
              type="button"
              className="wb-btn-xs is-amber"
              onClick={() => setAnchorSampleId(null)}
            >
              CLEAR MATCH
            </button>
          )}
        </div>

        <div className="wb-browser-actions">
          {pageCount > 1 && (
            <div className="wb-pager-inline">
              <Tooltip title="Previous Samples Page">
                <button
                  type="button"
                  className="wb-chain-page-btn"
                  disabled={safePage === 0}
                  aria-label="Previous samples page"
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                >
                  <ChevronLeft size={10} />
                </button>
              </Tooltip>
              <span className="wb-pager-txt">
                {safePage + 1}/{pageCount}
              </span>
              <Tooltip title="Next Samples Page">
                <button
                  type="button"
                  className="wb-chain-page-btn"
                  disabled={safePage >= pageCount - 1}
                  aria-label="Next samples page"
                  onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                >
                  <ChevronRight size={10} />
                </button>
              </Tooltip>
            </div>
          )}
        </div>
      </div>

      {visibleSamples.length === 0 ? (
        <div className="wb-browser-empty">
          <span className="wb-browser-empty-title">No samples loaded</span>
          <span className="wb-browser-empty-sub">
            Import local audio files or clips to audition and match similar sounds.
          </span>
        </div>
      ) : (
        <div className={`wb-browser-list wb-sample-grid ${compact ? 'is-compact' : ''}`}>
          {visibleSamples.map(({ entry, similarity }) => (
            <div
              key={entry.id}
              className={`wb-sample-card ${anchorSampleId === entry.id ? 'is-anchor' : ''}`}
            >
              <div className="wb-sample-left">
                <Tooltip title={playingId === entry.id ? `Stop ${entry.name}` : `Audition ${entry.name}`}>
                  <button
                    type="button"
                    className={`wb-sample-play ${playingId === entry.id ? 'active' : ''}`}
                    aria-label={`Audition ${entry.name}`}
                    disabled={!entry.buffer}
                    onClick={() => handleAudition(entry)}
                  >
                    {playingId === entry.id ? <Square size={10} aria-hidden="true" /> : <Play size={10} aria-hidden="true" />}
                  </button>
                </Tooltip>
                <div className="wb-sample-meta">
                  <span className="wb-sample-name" title={entry.name}>
                    {entry.name}
                  </span>
                  <div className="wb-sample-sub-row">
                    <span className="wb-sample-sub">
                      {entry.sourceLabel} · {formatSampleDuration(entry.duration)}
                    </span>
                    {similarity !== null && (
                      <span className="wb-sample-match">{Math.round(similarity * 100)}% MATCH</span>
                    )}
                  </div>
                </div>
              </div>

              <div className="wb-sample-actions">
                <Tooltip title={`Find similar to ${entry.name}`} description="Rank samples by acoustic similarity">
                  <button
                    type="button"
                    className={`wb-btn-xs ${anchorSampleId === entry.id ? 'is-green' : ''}`}
                    aria-label={`Find similar to ${entry.name}`}
                    disabled={!entry.vector}
                    onClick={() => setAnchorSampleId(anchorSampleId === entry.id ? null : entry.id)}
                  >
                    <Search size={10} aria-hidden="true" />
                    <span>SIMILAR</span>
                  </button>
                </Tooltip>
                <Tooltip title={`Add ${entry.name} to track`} description="Insert sample clip at the playhead">
                  <button
                    type="button"
                    className="wb-btn-xs is-cyan"
                    aria-label={`Add ${entry.name} to track`}
                    onClick={() => handleDropSample(entry)}
                  >
                    <Plus size={10} aria-hidden="true" />
                  </button>
                </Tooltip>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
