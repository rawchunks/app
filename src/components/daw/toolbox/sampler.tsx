import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileText,
  Loader2,
  Maximize2,
  Mic,
  Mic2,
  Plus,
  RefreshCw,
  Scissors,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { useActiveAccount, useActiveWallet, useAdminWallet } from 'thirdweb/react';
import { useDawStore } from '@/lib/daw/store';
import {
  DEFAULT_DEVICE_PARAMS,
  type DAWClip,
  type DAWTrack,
  type SamplerLoopMode,
  type SamplerZone,
} from '@/lib/daw/types';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { createStereoAudioBuffer } from '@/lib/daw/logger';
import { opfsStore } from '@/lib/daw/worker/pool';
import {
  getCachedDecodedAudioBuffer,
  setCachedDecodedAudioBuffer,
} from '@/lib/audio/fetch';
import { decodeAudioFile, extractPeaksFromBuffer } from '@/lib/audio/peaks';
import {
  submitSampleLicense,
  uploadSample,
  watchSampleScan,
  type SampleEvent,
  type SampleUpload,
} from '@/lib/api/editing';
import { sanitizeError } from '@/lib/api/voices';
import { getSmartAccountAdminWallet } from '@/lib/evm/wallet';
import { formatTrackBadgeCode, getStemColor } from '@/lib/daw/palette';
import { resolveSigner } from '@/lib/terms';
import type { Check, LicenseSource, Risk, Scan } from '@/lib/schema';
import { readTheme } from '@/lib/theme';
import { useMobile } from '@/hooks/use-viewport';
import { useGuideOwner } from '@/components/guide/owners';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { Tooltip } from '@/components/ui/tooltip';
import { tokenAlpha, tokenColor } from '@/components/daw/theme';
import {
  ActiveInstrumentRow,
  EmptyInstrumentCard,
  InstrumentInstanceSwitcher,
  InstrumentModalTabs,
  InstrumentPlayButton,
  useModalTabSwitch,
} from './shared';
import { LayerPreviewButton } from './preview';

const SampleReport = lazy(() =>
  import('@/components/songs/check').then((mod) => ({ default: mod.Report })),
);

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;
export const MIDI_NOTE_OPTIONS = Array.from({ length: 128 }, (_, i) => i); // C-1..G9 (full 0..127 MIDI range)
const DRAFT_SAMPLER_PREVIEW_ID = '__preview_sampler__';

export function syncSamplerZonesToHost(
  trackId: string,
  zones: readonly ExtendedSamplerZone[],
  fallbackClipId: number,
  deviceId?: string,
): void {
  const resolvedDeviceId =
    deviceId ??
    useDawStore
      .getState()
      .tracks.find((t) => t.id === trackId)
      ?.devices?.find((d) => d.kind === 'sampler')?.id;

  if (typeof dspHost?.clearSamplerZones === 'function') {
    try {
      dspHost.clearSamplerZones(trackId, resolvedDeviceId);
    } catch (err) {
      console.warn('[Sampler] clearSamplerZones deferred until engine init:', err);
    }
  }

  const capped = zones.slice(0, 64);
  capped.forEach((zone, idx) => {
    const loopMode = normalizeLoopMode(zone.loopMode);
    const lowVel =
      typeof zone.lowVel === 'number' && Number.isFinite(zone.lowVel)
        ? Math.max(0, Math.min(1, zone.lowVel))
        : 0;
    const highVel =
      typeof zone.highVel === 'number' && Number.isFinite(zone.highVel)
        ? Math.max(lowVel, Math.min(1, zone.highVel))
        : 1;
    const rrGroup = Math.max(0, Math.min(16, Math.round(zone.rrGroup ?? 0)));
    const rrIndex = Math.max(0, Math.min(255, Math.round(zone.rrIndex ?? 0)));
    const clipId =
      typeof zone.clipId === 'number' && zone.clipId > 0 ? zone.clipId : fallbackClipId;
    const normalizedZone: SamplerZone = {
      ...zone,
      ...(clipId > 0 ? { clipId } : {}),
      lowVel,
      highVel,
      loopMode,
      reversed: Boolean(zone.reversed),
      rrGroup,
      rrIndex,
    };

    if (typeof dspHost?.setSamplerZone === 'function') {
      try {
        dspHost.setSamplerZone(trackId, idx, normalizedZone, resolvedDeviceId);
      } catch (err) {
        console.warn('[Sampler] setSamplerZone deferred until engine init:', err);
      }
    }
    if (resolvedDeviceId && typeof dawEngine?.setSamplerZoneRoundRobin === 'function') {
      try {
        dawEngine.setSamplerZoneRoundRobin(trackId, resolvedDeviceId, idx, rrGroup, rrIndex);
      } catch (err) {
        console.warn('[Sampler] setSamplerZoneRoundRobin deferred until engine init:', err);
      }
    }
  });
}

/**
 * Builds a seamless forward+reverse ping-pong loop AudioBuffer for velocity-layered
 * `'pingpong'` zones so `setSamplerZones` preserves `lowVel..highVel` while playing true ping-pong.
 */
export function buildPingPongSliceBuffer(
  buffer: AudioBuffer,
  startSample: number,
  endSample: number,
): AudioBuffer {
  const total = Math.max(1, buffer.length);
  const start = Math.max(0, Math.min(total - 1, Math.round(startSample || 0)));
  const end = endSample > start ? Math.min(total, Math.round(endSample)) : total;
  const sliceLen = Math.max(1, end - start);
  const srcL = buffer.getChannelData(0);
  const srcR = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : srcL;
  const sr = buffer.sampleRate || 48000;
  if (sliceLen <= 1) {
    return createStereoAudioBuffer(
      new Float32Array([srcL[start] ?? 0]),
      new Float32Array([srcR[start] ?? 0]),
      sr,
    );
  }
  const outLen = sliceLen * 2 - 2;
  const outL = new Float32Array(outLen);
  const outR = new Float32Array(outLen);
  for (let i = 0; i < sliceLen; i++) {
    outL[i] = srcL[start + i];
    outR[i] = srcR[start + i];
  }
  for (let i = 1; i < sliceLen - 1; i++) {
    const revIdx = start + (sliceLen - 1 - i);
    outL[sliceLen - 1 + i] = srcL[revIdx];
    outR[sliceLen - 1 + i] = srcR[revIdx];
  }
  return createStereoAudioBuffer(outL, outR, sr);
}

export function buildSamplerZoneConfigs(
  trackId: string,
  zones: readonly ExtendedSamplerZone[],
  fallbackClipId: number,
  sr: number,
  buffer: AudioBuffer | null | undefined,
): { configs: SamplerZoneConfig[]; fullVelPingPongIndices: number[] } {
  const fullVelPingPongIndices: number[] = [];
  const configs: SamplerZoneConfig[] = zones.map((zone, idx) => {
    const loop = normalizeLoopMode(zone.loopMode);
    const lowVel =
      typeof zone.lowVel === 'number' && Number.isFinite(zone.lowVel)
        ? Math.max(0, Math.min(1, zone.lowVel))
        : 0;
    const highVel =
      typeof zone.highVel === 'number' && Number.isFinite(zone.highVel)
        ? Math.max(lowVel, Math.min(1, zone.highVel))
        : 1;
    const isFullVel = lowVel <= 0.001 && highVel >= 0.999;
    let zoneClipId = zone.clipId ?? fallbackClipId;
    let startSec = Math.max(0, (zone.startSample || 0) / sr);
    let endSec = zone.endSample > zone.startSample ? zone.endSample / sr : 0;

    if (loop === 'pingpong') {
      if (isFullVel) {
        fullVelPingPongIndices.push(idx);
      } else if (buffer && typeof dspHost?.uploadClip === 'function') {
        try {
          const ppBuf = buildPingPongSliceBuffer(buffer, zone.startSample || 0, zone.endSample || buffer.length);
          const ppKey = `sampler:${trackId}:pp:${zone.id || idx}:${zone.startSample || 0}:${zone.endSample || buffer.length}`;
          const meta = dspHost.uploadClip(ppKey, ppKey, ppBuf);
          if (meta && meta.clipId > 0) {
            zoneClipId = meta.clipId;
            startSec = 0;
            endSec = ppBuf.duration;
          }
        } catch (err) {
          console.warn('[Sampler] velocity-layered ping-pong buffer upload deferred:', err);
        }
      }
    }

    return {
      clipId: zoneClipId,
      lowNote: Math.max(0, Math.min(127, Math.round(zone.lowKey ?? 0))),
      highNote: Math.max(0, Math.min(127, Math.round(zone.highKey ?? 127))),
      rootNote: Math.max(0, Math.min(127, Math.round(zone.rootNote ?? 60))),
      lowVel,
      highVel,
      startSec,
      endSec,
      loopMode: loop !== 'off',
      gainDb: Math.max(-60, Math.min(24, Number.isFinite(zone.gainDb) ? zone.gainDb : 0)),
      pan: Math.max(-1, Math.min(1, Number.isFinite(zone.pan) ? zone.pan : 0)),
    };
  });
  return { configs, fullVelPingPongIndices };
}

export type SamplerPlayMode = 'oneshot' | 'gate' | 'loop' | 'pingpong';
export type SamplerEngineMode = 'repitch' | 'sliced' | 'elastic' | 'granular';

export interface ExtendedSamplerZone extends SamplerZone {
  playMode?: SamplerPlayMode;
}

const PLAY_MODE_OPTIONS: ReadonlyArray<{
  readonly mode: SamplerPlayMode;
  readonly label: string;
  readonly shortLabel: string;
  readonly desc: string;
}> = [
  { mode: 'oneshot', label: 'One-Shot', shortLabel: '1-SHOT', desc: 'Play full slice through on trigger' },
  { mode: 'gate', label: 'Gate', shortLabel: 'GATE', desc: 'Play slice while held and stop on release' },
  { mode: 'loop', label: 'Loop', shortLabel: 'LOOP', desc: 'Loop slice forward continuously while held' },
  { mode: 'pingpong', label: 'Ping-Pong', shortLabel: 'PING', desc: 'Alternate forward and reverse inside slice bounds' },
];

const ENGINE_MODE_OPTIONS: ReadonlyArray<{
  readonly mode: SamplerEngineMode;
  readonly label: string;
}> = [
  { mode: 'repitch', label: 'Repitch' },
  { mode: 'sliced', label: 'Sliced' },
  { mode: 'elastic', label: 'Elastic' },
  { mode: 'granular', label: 'Granular' },
];

function midiToLabel(midi: number): string {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  return `${NOTE_NAMES[clamped % 12]}${Math.floor(clamped / 12) - 1}`;
}

function normalizeLoopMode(mode: SamplerLoopMode | boolean | undefined): SamplerLoopMode {
  if (mode === 'forward' || mode === 'pingpong' || mode === 'off') return mode;
  return mode === true ? 'forward' : 'off';
}

function resolveZonePlayMode(zone: ExtendedSamplerZone | null | undefined): SamplerPlayMode {
  if (!zone) return 'oneshot';
  if (
    zone.playMode === 'oneshot' ||
    zone.playMode === 'gate' ||
    zone.playMode === 'loop' ||
    zone.playMode === 'pingpong'
  ) {
    return zone.playMode;
  }
  const loop = normalizeLoopMode(zone.loopMode);
  if (loop === 'pingpong') return 'pingpong';
  if (loop === 'forward') return 'loop';
  return 'oneshot';
}

function playModeToLoopMode(mode: SamplerPlayMode): SamplerLoopMode {
  if (mode === 'pingpong') return 'pingpong';
  if (mode === 'loop') return 'forward';
  return 'off';
}

function normalizeEngineMode(raw: unknown): SamplerEngineMode {
  if (raw === 'sliced' || raw === 'elastic' || raw === 'granular' || raw === 'repitch') {
    return raw;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const idx = Math.max(0, Math.min(3, Math.round(raw)));
    return ENGINE_MODE_OPTIONS[idx]?.mode ?? 'repitch';
  }
  return 'repitch';
}

function velNormToMidi(v: number | undefined, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.max(0, Math.min(127, Math.round(v * 127)));
}

function velMidiToNorm(midi: number): number {
  return Math.max(0, Math.min(1, Math.round(midi) / 127));
}

function formatGainDb(gainDb: number | undefined): string {
  const safe = Number.isFinite(gainDb) ? Number(gainDb) : 0;
  const rounded = Math.round(safe * 10) / 10;
  return `${rounded > 0 ? '+' : ''}${rounded}dB`;
}

function normalizeSamplerZone(
  zone: ExtendedSamplerZone,
  idx: number,
  totalSamples: number,
  fallbackUrl?: string,
): ExtendedSamplerZone {
  const maxEnd = Math.max(1, totalSamples);
  const startSample = Math.max(0, Math.min(maxEnd - 1, Math.round(zone.startSample || 0)));
  const endSample =
    zone.endSample > startSample
      ? Math.min(maxEnd, Math.round(zone.endSample))
      : maxEnd;
  const rawLowKey = Math.max(0, Math.min(127, Math.round(zone.lowKey ?? 48 + idx)));
  const rawHighKey = Math.max(0, Math.min(127, Math.round(zone.highKey ?? rawLowKey)));
  const lowKey = Math.min(rawLowKey, rawHighKey);
  const highKey = Math.max(rawLowKey, rawHighKey);
  const rootNote = Math.max(0, Math.min(127, Math.round(zone.rootNote ?? lowKey)));
  const rawLowVel = typeof zone.lowVel === 'number' && Number.isFinite(zone.lowVel) ? zone.lowVel : 0;
  const rawHighVel = typeof zone.highVel === 'number' && Number.isFinite(zone.highVel) ? zone.highVel : 1;
  const lowVel = Math.max(0, Math.min(1, Math.min(rawLowVel, rawHighVel)));
  const highVel = Math.max(0, Math.min(1, Math.max(rawLowVel, rawHighVel)));
  const rrGroup = Math.max(0, Math.min(16, Math.round(Number(zone.rrGroup) || 0)));
  const rrIndex = Math.max(0, Math.min(255, Math.round(Number(zone.rrIndex) || 0)));
  const playMode = resolveZonePlayMode(zone);
  return {
    ...zone,
    id: zone.id || `zone-${idx + 1}`,
    name: zone.name || `Slice ${idx + 1}`,
    url: zone.url || fallbackUrl,
    startSample,
    endSample,
    rootNote,
    lowKey,
    highKey,
    lowVel,
    highVel,
    gainDb: Math.max(-24, Math.min(12, Number.isFinite(zone.gainDb) ? zone.gainDb : 0)),
    pan: Math.max(-1, Math.min(1, Number.isFinite(zone.pan) ? zone.pan : 0)),
    loopMode: playModeToLoopMode(playMode),
    playMode,
    reversed: Boolean(zone.reversed),
    rrGroup,
    rrIndex,
  };
}

export function buildEqualZones(
  buffer: AudioBuffer,
  count: number,
  url?: string,
): ExtendedSamplerZone[] {
  const safeCount = Math.max(1, Math.min(16, Math.round(count)));
  const totalSamples = Math.max(safeCount, buffer.length);
  const step = totalSamples / safeCount;
  return Array.from({ length: safeCount }, (_, idx) => {
    const startSample = Math.round(idx * step);
    const endSample = idx === safeCount - 1 ? totalSamples : Math.max(startSample + 1, Math.round((idx + 1) * step));
    const key = Math.min(96, 48 + idx);
    return {
      id: `zone-${idx + 1}`,
      name: `Slice ${idx + 1}`,
      url,
      startSample,
      endSample,
      rootNote: key,
      lowKey: key,
      highKey: key,
      lowVel: 0,
      highVel: 1,
      gainDb: 0,
      pan: 0,
      loopMode: 'off',
      playMode: 'oneshot',
    };
  });
}

export function detectTransientZones(
  buffer: AudioBuffer,
  maxZones = 16,
  url?: string,
): ExtendedSamplerZone[] {
  const targetMax = Math.max(2, Math.min(16, Math.round(maxZones)));
  const totalSamples = buffer.length;
  const sr = Math.max(1, buffer.sampleRate || 44100);
  if (totalSamples < 16) return buildEqualZones(buffer, Math.min(4, targetMax), url);

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  const hop = Math.max(1, Math.round(sr * 0.01));
  const frameCount = Math.floor(totalSamples / hop);
  if (frameCount < 4) return buildEqualZones(buffer, Math.min(4, targetMax), url);

  const energy = new Float32Array(frameCount);
  let maxEnergy = 0;
  for (let f = 0; f < frameCount; f++) {
    let sumSq = 0;
    const base = f * hop;
    const end = Math.min(totalSamples, base + hop);
    for (let i = base; i < end; i++) {
      const s = ch1 ? 0.5 * ((ch0[i] ?? 0) + (ch1[i] ?? 0)) : (ch0[i] ?? 0);
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - base));
    energy[f] = rms;
    if (rms > maxEnergy) maxEnergy = rms;
  }

  if (maxEnergy < 1e-4) {
    return buildEqualZones(buffer, Math.min(8, targetMax), url);
  }

  // Compute half-wave rectified onset novelty
  const novelty = new Float32Array(frameCount);
  for (let f = 1; f < frameCount; f++) {
    const diff = energy[f] - energy[f - 1];
    novelty[f] = diff > 0 ? diff : 0;
  }

  // Adaptive local threshold peak picking
  const win = 6;
  const minGapFrames = Math.max(2, Math.round((totalSamples / sr / (targetMax * 1.6)) * (sr / hop)));
  const candidates: Array<{ frame: number; score: number }> = [];
  for (let f = 2; f < frameCount - 2; f++) {
    const val = novelty[f];
    if (val <= 0) continue;
    if (val < novelty[f - 1] || val < novelty[f + 1]) continue;
    let sum = 0;
    let cnt = 0;
    for (let k = Math.max(0, f - win); k <= Math.min(frameCount - 1, f + win); k++) {
      sum += novelty[k];
      cnt++;
    }
    const localMean = sum / Math.max(1, cnt);
    if (val > localMean * 1.6 + maxEnergy * 0.04) {
      candidates.push({ frame: f, score: val });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const pickedFrames: number[] = [];
  for (const cand of candidates) {
    if (pickedFrames.length >= targetMax - 1) break;
    const tooClose = pickedFrames.some((pf) => Math.abs(pf - cand.frame) < minGapFrames);
    if (!tooClose && cand.frame >= minGapFrames && cand.frame <= frameCount - minGapFrames) {
      pickedFrames.push(cand.frame);
    }
  }

  if (pickedFrames.length === 0) {
    return buildEqualZones(buffer, Math.min(8, targetMax), url);
  }

  pickedFrames.sort((a, b) => a - b);
  const boundaries = [0, ...pickedFrames.map((f) => Math.min(totalSamples - 1, f * hop)), totalSamples];
  const zones: ExtendedSamplerZone[] = [];
  for (let idx = 0; idx < boundaries.length - 1; idx++) {
    const startSample = boundaries[idx];
    const endSample = Math.max(startSample + 1, boundaries[idx + 1]);
    const key = Math.min(96, 48 + idx);
    zones.push({
      id: `zone-${idx + 1}`,
      name: `Slice ${idx + 1}`,
      url,
      startSample,
      endSample,
      rootNote: key,
      lowKey: key,
      highKey: key,
      lowVel: 0,
      highVel: 1,
      gainDb: 0,
      pan: 0,
      loopMode: 'off',
      playMode: 'oneshot',
    });
  }
  return zones;
}

function parseSfzNoteToken(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return fallback;
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum)) {
    return Math.max(0, Math.min(127, Math.round(asNum)));
  }
  const letters: Record<string, number> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
  const base = letters[trimmed[0]];
  if (base === undefined) return fallback;
  let pos = 1;
  let semi = base;
  if (trimmed[pos] === '#') {
    semi += 1;
    pos += 1;
  } else if (trimmed[pos] === 'b') {
    semi -= 1;
    pos += 1;
  }
  const oct = parseInt(trimmed.slice(pos), 10);
  if (!Number.isFinite(oct)) return fallback;
  return Math.max(0, Math.min(127, (oct + 1) * 12 + semi));
}

function parseSfzOpcodes(chunk: string): Record<string, string> {
  const out: Record<string, string> = {};
  const tokens = chunk.split(' ').filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const eq = tok.indexOf('=');
    if (eq <= 0) continue;
    const key = tok.slice(0, eq).trim().toLowerCase();
    let val = tok.slice(eq + 1).trim();
    if (key === 'sample') {
      while (i + 1 < tokens.length && !tokens[i + 1].includes('=')) {
        i += 1;
        val = `${val} ${tokens[i]}`;
      }
    }
    if (key) out[key] = val;
  }
  return out;
}

export function parseSfzZones(
  sfzText: string,
  totalSamples: number,
  fallbackUrl?: string,
): ExtendedSamplerZone[] {
  const cleanLines = sfzText
    .split('\n')
    .map((line) => {
      const commentIdx = line.indexOf('//');
      return (commentIdx >= 0 ? line.slice(0, commentIdx) : line).trim();
    })
    .filter(Boolean);

  let section: 'none' | 'global' | 'group' | 'region' = 'none';
  let globalOps: Record<string, string> = {};
  let groupOps: Record<string, string> = {};
  let regionOps: Record<string, string> = {};
  const regions: Array<Record<string, string>> = [];

  const flushRegion = () => {
    if (Object.keys(regionOps).length > 0) {
      regions.push({ ...globalOps, ...groupOps, ...regionOps });
      regionOps = {};
    }
  };

  for (const line of cleanLines) {
    let cursor = 0;
    while (cursor < line.length) {
      const tagStart = line.indexOf('<', cursor);
      if (tagStart > cursor) {
        const opChunk = line.slice(cursor, tagStart).trim();
        if (opChunk) {
          const ops = parseSfzOpcodes(opChunk);
          if (section === 'global') globalOps = { ...globalOps, ...ops };
          else if (section === 'group') groupOps = { ...groupOps, ...ops };
          else if (section === 'region') regionOps = { ...regionOps, ...ops };
        }
      }
      if (tagStart < 0) {
        const rest = line.slice(cursor).trim();
        if (rest) {
          const ops = parseSfzOpcodes(rest);
          if (section === 'global') globalOps = { ...globalOps, ...ops };
          else if (section === 'group') groupOps = { ...groupOps, ...ops };
          else if (section === 'region') regionOps = { ...regionOps, ...ops };
        }
        break;
      }
      const tagEnd = line.indexOf('>', tagStart + 1);
      if (tagEnd < 0) break;
      const tagName = line.slice(tagStart + 1, tagEnd).trim().toLowerCase();
      if (tagName === 'region') {
        flushRegion();
        section = 'region';
      } else if (tagName === 'group') {
        flushRegion();
        groupOps = {};
        section = 'group';
      } else if (tagName === 'global') {
        flushRegion();
        globalOps = {};
        groupOps = {};
        section = 'global';
      } else {
        flushRegion();
        section = 'none';
      }
      cursor = tagEnd + 1;
    }
  }
  flushRegion();

  const maxLen = Math.max(1, totalSamples);
  const regionRrGroups = new Map<string, number>();
  let nextRrGroup = 1;
  return regions.slice(0, 64).map((ops, idx) => {
    const keyVal = ops.key !== undefined ? parseSfzNoteToken(ops.key, 60) : null;
    const rawLowKey = keyVal ?? parseSfzNoteToken(ops.lokey, 0);
    const rawHighKey = keyVal ?? parseSfzNoteToken(ops.hikey, 127);
    const lowKey = Math.min(rawLowKey, rawHighKey);
    const highKey = Math.max(rawLowKey, rawHighKey);
    const rootNote = parseSfzNoteToken(ops.pitch_keycenter, keyVal ?? Math.round((lowKey + highKey) / 2));
    const rawLowVel = velMidiToNorm(Number.isFinite(Number(ops.lovel)) ? Number(ops.lovel) : 0);
    const rawHighVel = velMidiToNorm(Number.isFinite(Number(ops.hivel)) ? Number(ops.hivel) : 127);
    const lowVel = Math.min(rawLowVel, rawHighVel);
    const highVel = Math.max(rawLowVel, rawHighVel);
    const gainDb = Number.isFinite(Number(ops.volume))
      ? Math.max(-24, Math.min(12, Number(ops.volume)))
      : 0;
    const pan = Number.isFinite(Number(ops.pan))
      ? Math.max(-1, Math.min(1, Number(ops.pan) / 100))
      : 0;
    const startSample = Number.isFinite(Number(ops.offset))
      ? Math.max(0, Math.min(maxLen - 1, Math.round(Number(ops.offset))))
      : 0;
    const endSample = Number.isFinite(Number(ops.end))
      ? Math.max(startSample + 1, Math.min(maxLen, Math.round(Number(ops.end))))
      : maxLen;
    const loopRaw = (ops.loop_mode ?? '').toLowerCase();
    const playMode: SamplerPlayMode =
      loopRaw === 'loop_continuous' || loopRaw === 'loop_sustain'
        ? 'loop'
        : loopRaw === 'one_shot'
          ? 'oneshot'
          : 'gate';
    const loopMode = playModeToLoopMode(playMode);
    const seqLen = Number.isFinite(Number(ops.seq_length)) ? Math.round(Number(ops.seq_length)) : 0;
    let rrGroup = 0;
    let rrIndex = 0;
    if (seqLen > 1) {
      const regionKey = `${lowKey}:${highKey}:${Math.round(lowVel * 127)}:${Math.round(highVel * 127)}`;
      const existing = regionRrGroups.get(regionKey);
      if (existing !== undefined) {
        rrGroup = existing;
      } else {
        rrGroup = ((nextRrGroup - 1) % 16) + 1;
        nextRrGroup += 1;
        regionRrGroups.set(regionKey, rrGroup);
      }
      rrIndex = Number.isFinite(Number(ops.seq_position))
        ? Math.max(0, Math.min(255, Math.round(Number(ops.seq_position)) - 1))
        : 0;
    }
    return {
      id: `sfz-zone-${idx + 1}`,
      name: ops.sample || `SFZ Zone ${idx + 1}`,
      url: fallbackUrl ?? ops.sample ?? '',
      rootNote,
      lowKey,
      highKey,
      lowVel,
      highVel,
      startSample,
      endSample,
      loopMode,
      playMode,
      gainDb,
      pan,
      ...(rrGroup > 0 ? { rrGroup, rrIndex } : {}),
    };
  });
}

async function resolveUserAddress(): Promise<string | undefined> {
  try {
    const mod = await import('@/lib/store');
    const addr = mod.store.getState().userAddress?.trim();
    return addr || undefined;
  } catch (err) {
    console.warn('[Sampler] Could not resolve user address:', err);
    return undefined;
  }
}

export interface SamplerVoiceCapture {
  file: File;
  name: string;
  durationSec: number;
  sourceKind: Provenance;
  isChopFromSong: boolean;
  sourceClipUrl?: string | null;
}

export interface SamplerProps {
  track?: DAWTrack;
  active?: boolean;
  inline?: boolean;
  onImportComplete?: (trackId: string) => void;
  onCaptureVoice?: (payload: SamplerVoiceCapture) => void;
}

export type Provenance = 'upload' | 'mic' | 'chop';

export type Gate =
  | { status: 'idle' }
  | { status: 'checking'; scanId?: string }
  | { status: 'caution'; scanId: string; scan: Scan }
  | { status: 'blocked'; scanId: string; scan: Scan };

export interface LicenseChoice {
  readonly id: 'library' | 'stem' | 'original' | 'other';
  readonly value: LicenseSource;
  readonly label: string;
}

export const LICENSE_SOURCES: readonly LicenseChoice[] = [
  { id: 'library', value: 'splice', label: 'Sample library' },
  { id: 'stem', value: 'tracklib', label: 'Licensed stem' },
  { id: 'original', value: 'original', label: 'Original recording' },
  { id: 'other', value: 'other', label: 'Other' },
] as const;

export interface Clearance {
  scanId: string;
  audioHash: string;
  source: LicenseSource;
  filename: string;
  address: string;
  timestamp: string;
}

export type Outcome =
  | { action: 'import'; url: string; exempt: boolean }
  | { action: 'watch'; scanId: string }
  | { action: 'gate'; gate: Extract<Gate, { status: 'caution' | 'blocked' }> }
  | { action: 'error'; message: string };

function stripExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

export function canBypassScan(
  sourceKind: Provenance,
  sourceClipUrl: string | null | undefined,
): sourceClipUrl is string {
  if (sourceKind !== 'chop' || typeof sourceClipUrl !== 'string') return false;
  const trimmed = sourceClipUrl.trim();
  if (!trimmed) return false;
  return !trimmed.startsWith('blob:') && !trimmed.startsWith('data:');
}

export function licenseLabel(source: LicenseSource): string {
  const match = LICENSE_SOURCES.find((item) => item.value === source);
  if (match) return match.label;
  if (source === 'original') return 'Original recording';
  if (source === 'other') return 'Other';
  return 'Loop library';
}

export function buildClearanceMessage(input: Clearance): string {
  return [
    '=== RawChunks SAMPLE LICENSE CLEARANCE ===',
    `Scan ID: ${input.scanId}`,
    `Audio Hash: ${input.audioHash}`,
    `License Type: ${licenseLabel(input.source)}`,
    `Proof File: ${input.filename}`,
    `Signer Address: ${input.address}`,
    `Timestamp: ${input.timestamp}`,
    '',
    'I confirm that I hold a valid license or ownership rights for this audio sample, accept full personal legal and financial responsibility for its use, and authorize mix-only import into this project.',
  ].join('\n');
}

export function scanToCheck(scan: Scan, songId: string, audioUrl: string): Check {
  const risk: Risk | null = scan.risk === 'exempt' ? 'clear' : (scan.risk ?? null);
  return {
    id: scan.id,
    song_id: scan.song_id ?? songId,
    audio_url: audioUrl || scan.audio_url || '',
    audio_hash: scan.audio_hash,
    scope: 'audio',
    status: scan.status,
    risk,
    score: scan.score,
    matches: Array.isArray(scan.matches) ? scan.matches : [],
    error: scan.error ?? null,
    duration_ms:
      typeof scan.duration_sec === 'number' && Number.isFinite(scan.duration_sec)
        ? Math.round(scan.duration_sec * 1000)
        : null,
    created_at: scan.created_at,
    completed_at: scan.completed_at ?? null,
  };
}

export function formatMatchSummary(scan: Scan): string {
  const matches = Array.isArray(scan.matches) ? scan.matches : [];
  if (matches.length === 0) return '';
  const top = matches[0];
  const title = top?.title?.trim() || 'Matched recording';
  const artists = Array.isArray(top?.artists) ? top.artists.filter(Boolean).join(', ') : '';
  const base = artists ? `"${title}" — ${artists}` : `"${title}"`;
  return matches.length > 1 ? `${base} (+${matches.length - 1})` : base;
}

export function formatSamplerSummary(
  fileName: string,
  durationSec: number,
  numSlices: number,
  gate: Gate,
): string {
  if (gate.status === 'checking') return `${fileName} · Checking...`;
  if (gate.status === 'caution') return `${fileName} · License required`;
  if (gate.status === 'blocked') return `${fileName} · Blocked`;
  return `${fileName} · ${durationSec.toFixed(1)}s · ${numSlices} slices`;
}

export function resolveUploadOutcome(upload: SampleUpload): Outcome {
  const scan = upload.scan;
  const scanId = upload.scanId ?? scan?.id;

  if (scan?.status === 'error') {
    return {
      action: 'error',
      message: sanitizeError(scan.error, 'Sample verification failed.'),
    };
  }
  if (scan?.status === 'ready') {
    if (scan.risk === 'caution' && scanId) {
      return { action: 'gate', gate: { status: 'caution', scanId, scan } };
    }
    if (scan.risk === 'match' && scanId) {
      return { action: 'gate', gate: { status: 'blocked', scanId, scan } };
    }
    const url = upload.url || scan.audio_url || '';
    if (url && (scan.risk === 'clear' || scan.risk === 'exempt' || upload.exempt)) {
      return { action: 'import', url, exempt: Boolean(upload.exempt || scan.risk === 'exempt') };
    }
  }
  if (upload.url) {
    return { action: 'import', url: upload.url, exempt: Boolean(upload.exempt) };
  }
  if (scanId) {
    return { action: 'watch', scanId };
  }
  return { action: 'error', message: 'Could not verify sample.' };
}

export function resolveEventOutcome(scanId: string, event: SampleEvent): Outcome | null {
  if (event.type === 'error' || event.scan?.status === 'error') {
    return {
      action: 'error',
      message: sanitizeError(event.error ?? event.scan?.error, 'Sample verification failed.'),
    };
  }
  const scan = event.scan;
  const isTerminal = event.type === 'complete' || scan?.status === 'ready';
  if (!isTerminal) return null;

  if (scan?.risk === 'caution') {
    return { action: 'gate', gate: { status: 'caution', scanId: scan.id || scanId, scan } };
  }
  if (scan?.risk === 'match') {
    return { action: 'gate', gate: { status: 'blocked', scanId: scan.id || scanId, scan } };
  }
  const url = event.url || scan?.audio_url || '';
  if (url) {
    return { action: 'import', url, exempt: scan?.risk === 'exempt' };
  }
  return { action: 'error', message: 'Sample verification completed without audio URL.' };
}

interface CautionGateProps {
  scanId: string;
  scan: Scan;
  onCleared: (url: string) => Promise<void>;
  onReplace: () => void;
}

const CautionGate: React.FC<CautionGateProps> = ({
  scanId,
  scan,
  onCleared,
  onReplace,
}) => {
  const account = useActiveAccount();
  const activeWallet = useActiveWallet();
  const rawAdminWallet = useAdminWallet();
  const adminWallet = getSmartAccountAdminWallet(activeWallet, account, rawAdminWallet);

  const [proofFile, setProofFile] = useState<File | null>(null);
  const [sourceId, setSourceId] = useState<LicenseChoice['id']>('library');
  const [submitting, setSubmitting] = useState(false);

  const proofInputRef = useRef<HTMLInputElement | null>(null);
  const submitAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitAbortRef.current?.abort();
      submitAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    setProofFile(null);
    setSourceId('library');
  }, [scanId]);

  const selectedSource =
    LICENSE_SOURCES.find((item) => item.id === sourceId) ?? LICENSE_SOURCES[0];
  const matchSummary = useMemo(() => formatMatchSummary(scan), [scan]);

  const handleSignAndImport = async () => {
    if (!proofFile || submitting) return;
    const signer = resolveSigner(account, adminWallet);
    if (!signer) {
      toast.error('Connect your account to sign license clearance.');
      return;
    }

    submitAbortRef.current?.abort();
    const controller = new AbortController();
    submitAbortRef.current = controller;
    setSubmitting(true);

    try {
      const timestamp = new Date().toISOString();
      const message = buildClearanceMessage({
        scanId,
        audioHash: scan.audio_hash,
        source: selectedSource.value,
        filename: proofFile.name,
        address: signer.address,
        timestamp,
      });
      const signature = await signer.signMessage({ message });
      if (controller.signal.aborted) return;

      const userAddress = (await resolveUserAddress()) ?? signer.address;
      const result = await submitSampleLicense(scanId, {
        file: proofFile,
        source: selectedSource.value,
        address: signer.address,
        signature,
        message,
        userAddress,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;

      await onCleared(result.url);
    } catch (err) {
      if (!controller.signal.aborted) {
        toast.error(sanitizeError(err, 'Could not submit license proof.'));
      }
    } finally {
      if (submitAbortRef.current === controller) {
        submitAbortRef.current = null;
      }
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  return (
    <div
      className="alert-warning sample-gate-panel"
      role="status"
    >
      <div className="sample-gate-head">
        <span className="sample-gate-title">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>SHARED SAMPLE — LICENSE REQUIRED</span>
        </span>
        {matchSummary && (
          <Tooltip title="Matched Recording" description={matchSummary}>
            <span className="sample-gate-match">
              {matchSummary}
            </span>
          </Tooltip>
        )}
      </div>

      <div className="sample-license-row">
        <input
          ref={proofInputRef}
          type="file"
          accept=".pdf,.png,.jpg,.jpeg,.webp,.txt"
          className="sample-file-input"
          aria-label="Upload license proof"
          onChange={(e) => {
            const next = e.target.files?.[0] ?? null;
            setProofFile(next);
            e.target.value = '';
          }}
        />
        <Tooltip title="Upload License Proof" description="Attach a PDF, image, or text receipt proving your usage rights">
          <Button
            size="xs"
            variant="warning"
            disabled={submitting}
            onClick={() => proofInputRef.current?.click()}
          >
            <FileText size={12} aria-hidden="true" />
            <span>LICENSE</span>
          </Button>
        </Tooltip>
        <Tooltip
          title={proofFile ? 'License Proof File' : 'Upload License Proof'}
          description={proofFile?.name ?? 'Attach a PDF, image, or text receipt proving your rights'}
        >
          <span className="sample-license-name">
            {proofFile ? proofFile.name : 'No file selected'}
          </span>
        </Tooltip>
        <Tooltip title="License Source" description="Select where this licensed audio sample originates">
          <Select
            value={sourceId}
            onValueChange={(next) => {
              const choice = LICENSE_SOURCES.find((item) => item.id === next);
              if (choice) setSourceId(choice.id);
            }}
          >
            <SelectTrigger
              className="daw-ui-btn"
              aria-label="License source"
              disabled={submitting}
            >
              <span>{selectedSource.label}</span>
              <ChevronDown size={11} aria-hidden="true" />
            </SelectTrigger>
            <SelectContent sheetTitle="LICENSE SOURCE" align="end">
              {LICENSE_SOURCES.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Tooltip>
      </div>

      <div className="sample-gate-actions">
        <Tooltip
          title="Sign & Import Sample"
          description={proofFile ? 'Sign license attestation and import for mix-only use' : 'Upload a license proof file first'}
          className="wb-tip"
        >
          <Button
            size="xs"
            variant="primary"
            disabled={!proofFile || submitting}
            onClick={() => void handleSignAndImport()}
          >
            {submitting ? (
              <>
                <Loader2 size={12} className="song-spin" aria-hidden="true" />
                <span>SIGNING...</span>
              </>
            ) : (
              <span>SIGN &amp; IMPORT</span>
            )}
          </Button>
        </Tooltip>
        <Tooltip title="Replace Sample" description="Choose a different audio file instead" className="wb-tip">
          <Button size="xs" variant="ghost" disabled={submitting} onClick={onReplace}>
            REPLACE
          </Button>
        </Tooltip>
      </div>
    </div>
  );
};

export const Sampler: React.FC<SamplerProps> = ({
  track: propTrack,
  onImportComplete,
  onCaptureVoice,
  active = true,
  inline = false,
}) => {
  const songId = useDawStore((s) => s.songId);
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const addTrack = useDawStore((s) => s.addTrack);
  const addInstrumentTrack = useDawStore((s) => s.addInstrumentTrack);
  const addClip = useDawStore((s) => s.addClip);
  const addTrackDevice = useDawStore((s) => s.addTrackDevice);
  const updateTrackDevice = useDawStore((s) => s.updateTrackDevice);
  const isPlaying = useDawStore((s) => s.isPlaying);

  const boundSamplerTrack = useMemo(() => {
    if (propTrack && (propTrack.instrumentKind === 'sampler' || propTrack.type === 'sample')) {
      return propTrack;
    }
    const sel = tracks.find((t) => t.id === selectedTrackId);
    if (sel && (sel.instrumentKind === 'sampler' || sel.type === 'sample')) {
      return sel;
    }
    return (
      tracks.find(
        (t) =>
          t.instrumentKind === 'sampler' ||
          (t.devices ?? []).some((d) => d.kind === 'sampler') ||
          (t.samplerZones && t.samplerZones.length > 0),
      ) ??
      tracks.find((t) => t.type === 'sample') ??
      null
    );
  }, [propTrack, tracks, selectedTrackId]);

  const theme = useMemo(() => readTheme(), []);
  const isMobile = useMobile();

  const [isDragging, setIsDragging] = useState(false);
  const [audioBuffer, setAudioBuffer] = useState<AudioBuffer | null>(null);
  const [fileName, setFileName] = useState<string>('');
  const [fileUrl, setFileUrl] = useState<string>('');
  const [sampleOpfsKey, setSampleOpfsKey] = useState<string>('');
  const [peaks, setPeaks] = useState<number[]>([]);
  const [numSlices, setNumSlices] = useState<number>(8);
  const [zones, setZones] = useState<ExtendedSamplerZone[]>([]);
  const [slicePage, setSlicePage] = useState<number>(0);
  const [chopPage, setChopPage] = useState<number>(0);
  const [activeSlice, setActiveSlice] = useState<number | null>(null);
  const [draggingBoundary, setDraggingBoundary] = useState<number | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [importing, setImporting] = useState(false);
  const [choppingTrackId, setChoppingTrackId] = useState<string | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  useModalTabSwitch('sampler', setIsModalOpen);
  const [sourceKind, setSourceKind] = useState<Provenance>('upload');
  const [sourceClipUrl, setSourceClipUrl] = useState<string | null>(null);
  const [gate, setGate] = useState<Gate>({ status: 'idle' });
  const [reportOpen, setReportOpen] = useState(false);
  const [engineMode, setEngineMode] = useState<SamplerEngineMode>('repitch');
  const [waveSize, setWaveSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });

  // ADSR envelope state
  const [attack, setAttack] = useState<number>(0.005);
  const [decay, setDecay] = useState<number>(0.18);
  const [sustain, setSustain] = useState<number>(0.8);
  const [release, setRelease] = useState<number>(0.25);

  // Granular synthesis state (params 8..12)
  const [grainMs, setGrainMs] = useState<number>(60);
  const [density, setDensity] = useState<number>(8);
  const [jitter, setJitter] = useState<number>(0.15);
  const [detune, setDetune] = useState<number>(5);
  const [spread, setSpread] = useState<number>(0.35);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sfzInputRef = useRef<HTMLInputElement | null>(null);
  const captureUnsubRef = useRef<(() => void) | null>(null);
  const captureLeftRef = useRef<Float32Array[]>([]);
  const captureRightRef = useRef<Float32Array[]>([]);
  const captureFramesRef = useRef<number>(0);
  const captureSampleRateRef = useRef<number>(48000);
  const isRecordingRef = useRef<boolean>(false);
  const waveBoxRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const modalCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const ownsObjectUrlRef = useRef<boolean>(false);
  const scanAbortRef = useRef<AbortController | null>(null);
  const dragBoundaryRef = useRef<{ idx: number; moved: boolean } | null>(null);
  const hydratedSigRef = useRef<string>('');
  const manualResetTrackRef = useRef<string | null>(null);
  const gateHeldRef = useRef<boolean>(false);
  const activePreviewRef = useRef<{
    trackId: string;
    midi: number;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const previewSeqRef = useRef<number>(0);
  const prevBoundTrackIdRef = useRef<string | null>(boundSamplerTrack?.id ?? null);
  const audioBufferRef = useRef<AudioBuffer | null>(audioBuffer);
  audioBufferRef.current = audioBuffer;
  const fileUrlRef = useRef<string>(fileUrl);
  fileUrlRef.current = fileUrl;
  const zonesRef = useRef<ExtendedSamplerZone[]>(zones);
  zonesRef.current = zones;

  const cancelScan = useCallback(() => {
    if (scanAbortRef.current) {
      scanAbortRef.current.abort();
      scanAbortRef.current = null;
    }
  }, []);

  const stopSamplerPreview = useCallback(() => {
    previewSeqRef.current += 1;
    const activePrev = activePreviewRef.current;
    activePreviewRef.current = null;
    if (activePrev) {
      if (activePrev.timer !== null) clearTimeout(activePrev.timer);
      if (typeof dspHost?.releaseSamplerNote === 'function') {
        try {
          dspHost.releaseSamplerNote(activePrev.trackId, activePrev.midi);
        } catch (err) {
          console.warn('[Sampler] releaseSamplerNote failed during stop:', err);
        }
      }
    }
    setPreviewing(false);
  }, []);

  useEffect(
    () => () => {
      cancelScan();
      stopSamplerPreview();
      if (isRecordingRef.current) {
        isRecordingRef.current = false;
        try {
          dspHost.setCaptureActive(false);
        } catch (err) {
          console.warn('[Sampler] setCaptureActive(false) failed during unmount:', err);
        }
      }
      captureUnsubRef.current?.();
      captureUnsubRef.current = null;
    },
    [cancelScan, stopSamplerPreview],
  );

  // Persist zones to bound sampler track, upload sample PCM, and push multi-layer velocity zones
  const syncZonesToTrack = useCallback(
    (
      trackId: string,
      nextZones: ExtendedSamplerZone[],
      deviceId?: string,
      bufferOverride?: AudioBuffer | null,
      urlOverride?: string,
    ) => {
      const buf = bufferOverride !== undefined ? bufferOverride : audioBufferRef.current;
      const url = urlOverride ?? fileUrlRef.current;
      let resolvedClipId = nextZones.find((z) => typeof z.clipId === 'number' && z.clipId > 0)?.clipId ?? 0;

      if (buf && typeof dspHost?.uploadClip === 'function') {
        try {
          const meta = dspHost.uploadClip(`sampler:${trackId}`, url || `sampler:${trackId}`, buf);
          if (meta.clipId > 0) {
            resolvedClipId = meta.clipId;
          }
        } catch (err) {
          console.warn('[Sampler] uploadClip deferred until engine init:', err);
        }
      }

      const zonesWithClip: ExtendedSamplerZone[] = nextZones.map((z) => ({
        ...z,
        ...(resolvedClipId > 0 ? { clipId: resolvedClipId } : {}),
      }));

      useDawStore.setState((state) => ({
        tracks: state.tracks.map((t) =>
          t.id === trackId ? { ...t, samplerZones: zonesWithClip } : t,
        ),
      }));

      const sr = Math.max(1, buf?.sampleRate || dspHost.sampleRate || 48000);
      const { configs: zoneConfigs, fullVelPingPongIndices } = buildSamplerZoneConfigs(
        trackId,
        zonesWithClip,
        resolvedClipId,
        sr,
        buf,
      );

      if (typeof dspHost?.setSamplerZones === 'function') {
        try {
          dspHost.setSamplerZones(trackId, zoneConfigs);
        } catch (err) {
          console.warn('[Sampler] setSamplerZones deferred until engine init:', err);
        }
      }

      if (typeof dspHost?.setSamplerZone === 'function') {
        for (const idx of fullVelPingPongIndices) {
          const zone = zonesWithClip[idx];
          if (!zone) continue;
          try {
            dspHost.setSamplerZone(trackId, idx, zone, deviceId);
          } catch (err) {
            console.warn('[Sampler] setSamplerZone deferred until engine init:', err);
          }
        }
      }
      if (typeof dawEngine?.setSamplerZoneRoundRobin === 'function') {
        zonesWithClip.forEach((zone, idx) => {
          try {
            dawEngine.setSamplerZoneRoundRobin(
              trackId,
              deviceId ?? '__inst_sampler__',
              idx,
              Math.max(0, Math.min(8, Math.round(zone.rrGroup ?? 0))),
              Math.max(0, Math.min(7, Math.round(zone.rrIndex ?? 0))),
            );
          } catch (err) {
            console.warn('[Sampler] setSamplerZoneRoundRobin deferred until engine init:', err);
          }
        });
      }
    },
    [],
  );

  // Sync ADSR edits to the active bound sampler track device if one exists
  const updateAdsr = useCallback(
    (key: 'attack' | 'decay' | 'sustain' | 'release', value: number) => {
      if (key === 'attack') setAttack(value);
      if (key === 'decay') setDecay(value);
      if (key === 'sustain') setSustain(value);
      if (key === 'release') setRelease(value);

      if (boundSamplerTrack) {
        const samplerDev = (boundSamplerTrack.devices ?? []).find((d) => d.kind === 'sampler');
        if (samplerDev) {
          updateTrackDevice(boundSamplerTrack.id, samplerDev.id, {
            params: { [key]: value },
          });
        }
      }
    },
    [boundSamplerTrack, updateTrackDevice],
  );

  // Sync pitch/time playback engine mode (Repitch / Sliced / Elastic / Granular) to sampler device
  const updateEngineMode = useCallback(
    (mode: SamplerEngineMode) => {
      setEngineMode(mode);
      if (boundSamplerTrack) {
        const samplerDev = (boundSamplerTrack.devices ?? []).find((d) => d.kind === 'sampler');
        if (samplerDev) {
          updateTrackDevice(boundSamplerTrack.id, samplerDev.id, {
            params: { playbackMode: mode },
          });
        }
      }
    },
    [boundSamplerTrack, updateTrackDevice],
  );

  // Sync Granular synthesis parameters (params 8..12) to sampler device
  const updateGranularParam = useCallback(
    (key: 'grainMs' | 'density' | 'jitter' | 'detune' | 'spread', value: number) => {
      if (key === 'grainMs') setGrainMs(value);
      if (key === 'density') setDensity(value);
      if (key === 'jitter') setJitter(value);
      if (key === 'detune') setDetune(value);
      if (key === 'spread') setSpread(value);
      if (boundSamplerTrack) {
        const samplerDev = (boundSamplerTrack.devices ?? []).find((d) => d.kind === 'sampler');
        if (samplerDev) {
          updateTrackDevice(boundSamplerTrack.id, samplerDev.id, {
            params: { [key]: value },
          });
        }
      }
    },
    [boundSamplerTrack, updateTrackDevice],
  );

  const handleSfzImport = useCallback(
    async (file: File) => {
      try {
        const text = await file.text();
        const totalSamples = audioBufferRef.current?.length ?? 48000;
        const parsed = parseSfzZones(text, totalSamples, fileUrlRef.current || undefined);
        if (parsed.length === 0) {
          toast.info('No <region> entries found in SFZ file');
          return;
        }
        setZones(parsed);
        setActiveSlice(0);
        setSlicePage(0);
        if (boundSamplerTrack) {
          const dev = (boundSamplerTrack.devices ?? []).find((d) => d.kind === 'sampler');
          syncZonesToTrack(boundSamplerTrack.id, parsed, dev?.id);
        }
        toast.success(`Imported ${parsed.length} SFZ zone${parsed.length === 1 ? '' : 's'} from ${file.name}`);
      } catch (err) {
        console.warn('[Sampler] SFZ import failed:', err);
        toast.error('Failed to parse SFZ zone map');
      }
    },
    [boundSamplerTrack, syncZonesToTrack],
  );

  // Auto-hydrate PCM waveform & zones on mount, modal reopen, or track switch
  const boundSamplerDev = useMemo(
    () => (boundSamplerTrack?.devices ?? []).find((d) => d.kind === 'sampler') ?? null,
    [boundSamplerTrack],
  );
  const boundFirstClip = useMemo(
    () => boundSamplerTrack?.clips.find((c) => Boolean(c.buffer || c.url)) ?? boundSamplerTrack?.clips[0] ?? null,
    [boundSamplerTrack],
  );
  const boundDevSampleUrl =
    typeof boundSamplerDev?.params?.sampleUrl === 'string'
      ? boundSamplerDev.params.sampleUrl.trim()
      : '';
  const boundDevOpfsKey =
    typeof boundSamplerDev?.params?.sampleOpfsKey === 'string'
      ? boundSamplerDev.params.sampleOpfsKey.trim()
      : '';
  const boundDevSampleName =
    typeof boundSamplerDev?.params?.sampleName === 'string'
      ? boundSamplerDev.params.sampleName.trim()
      : '';

  useEffect(() => {
    const nextId = boundSamplerTrack?.id ?? null;
    if (prevBoundTrackIdRef.current === nextId) return;
    prevBoundTrackIdRef.current = nextId;
    stopSamplerPreview();
    if (!boundSamplerTrack) return;
    const zoneUrl =
      boundSamplerTrack.samplerZones?.find((z) => typeof z.url === 'string' && z.url.trim())?.url?.trim() ?? '';
    const hasCandidate = Boolean(
      boundFirstClip?.buffer || boundFirstClip?.id || boundDevSampleUrl || boundFirstClip?.url || zoneUrl || boundDevOpfsKey,
    );
    if (!hasCandidate) {
      hydratedSigRef.current = '';
      manualResetTrackRef.current = null;
      setAudioBuffer(null);
      setFileName('');
      setFileUrl('');
      setSampleOpfsKey('');
      setPeaks([]);
      setZones([]);
      setActiveSlice(null);
      setGate({ status: 'idle' });
    }
  }, [boundSamplerTrack, boundFirstClip, boundDevSampleUrl, boundDevOpfsKey, stopSamplerPreview]);

  useEffect(() => {
    if (!boundSamplerTrack) return;
    if (manualResetTrackRef.current && manualResetTrackRef.current !== boundSamplerTrack.id) {
      manualResetTrackRef.current = null;
    }
    if (manualResetTrackRef.current === boundSamplerTrack.id) return;

    const zoneUrl =
      boundSamplerTrack.samplerZones?.find((z) => typeof z.url === 'string' && z.url.trim())?.url?.trim() ?? '';
    const candidateUrl = boundDevSampleUrl || boundFirstClip?.url || zoneUrl || '';
    const hasCandidate = Boolean(
      boundFirstClip?.buffer || boundFirstClip?.id || candidateUrl || boundDevOpfsKey,
    );
    if (!hasCandidate) return;

    const sig = `${boundSamplerTrack.id}|${boundFirstClip?.id ?? ''}|${candidateUrl}|${boundDevOpfsKey}`;
    if (hydratedSigRef.current === sig && audioBufferRef.current) return;

    let cancelled = false;
    const opfsCandidates = [
      boundDevOpfsKey,
      boundFirstClip?.id ? `sampler:${boundFirstClip.id}` : '',
      boundFirstClip?.id ? `rec:${boundFirstClip.id}` : '',
      `sampler:${boundSamplerTrack.id}`,
    ].filter(Boolean);

    void (async () => {
      let decoded: AudioBuffer | null = boundFirstClip?.buffer ?? null;
      if (!decoded && boundFirstClip && typeof dawEngine.getClipAudioBuffer === 'function') {
        decoded = dawEngine.getClipAudioBuffer(boundSamplerTrack.id, boundFirstClip.id) ?? null;
      }
      if (!decoded && candidateUrl) {
        decoded = getCachedDecodedAudioBuffer(candidateUrl);
      }

      let resolvedUrl = candidateUrl;
      let resolvedOpfsKey = boundDevOpfsKey;
      let ownsNewUrl = false;

      if (!decoded) {
        for (const key of opfsCandidates) {
          try {
            const stored = await opfsStore.get(key);
            if (cancelled) return;
            if (stored.bytes && stored.bytes.byteLength > 0) {
              const blob = new Blob([stored.bytes], {
                type: stored.entry?.contentType || 'audio/wav',
              });
              decoded = await decodeAudioFile(blob);
              if (cancelled) return;
              resolvedOpfsKey = key;
              if (!resolvedUrl || resolvedUrl.startsWith('blob:')) {
                resolvedUrl = URL.createObjectURL(blob);
                ownsNewUrl = true;
              }
              break;
            }
          } catch (err) {
            console.warn('[Sampler] Cache lookup skipped for key:', key, err);
          }
        }
      }

      if (!decoded && candidateUrl) {
        try {
          const res = await fetch(candidateUrl);
          if (cancelled) return;
          if (res.ok) {
            const blob = await res.blob();
            if (cancelled) return;
            decoded = await decodeAudioFile(blob);
          }
        } catch (err) {
          console.warn('[Sampler] Source URL fetch failed:', candidateUrl, err);
        }
      }

      if (cancelled || !decoded) return;

      if (resolvedUrl) {
        setCachedDecodedAudioBuffer(resolvedUrl, decoded);
      }

      const devParams = boundSamplerDev?.params;
      if (devParams) {
        if (typeof devParams.attack === 'number' && Number.isFinite(devParams.attack)) {
          setAttack(devParams.attack);
        }
        if (typeof devParams.decay === 'number' && Number.isFinite(devParams.decay)) {
          setDecay(devParams.decay);
        }
        if (typeof devParams.sustain === 'number' && Number.isFinite(devParams.sustain)) {
          setSustain(devParams.sustain);
        }
        if (typeof devParams.release === 'number' && Number.isFinite(devParams.release)) {
          setRelease(devParams.release);
        }
        if (devParams.playbackMode !== undefined) {
          setEngineMode(normalizeEngineMode(devParams.playbackMode));
        }
        if (typeof devParams.grainMs === 'number' && Number.isFinite(devParams.grainMs)) {
          setGrainMs(devParams.grainMs);
        }
        if (typeof devParams.density === 'number' && Number.isFinite(devParams.density)) {
          setDensity(devParams.density);
        }
        if (typeof devParams.jitter === 'number' && Number.isFinite(devParams.jitter)) {
          setJitter(devParams.jitter);
        }
        if (typeof devParams.detune === 'number' && Number.isFinite(devParams.detune)) {
          setDetune(devParams.detune);
        }
        if (typeof devParams.spread === 'number' && Number.isFinite(devParams.spread)) {
          setSpread(devParams.spread);
        }
      }

      const rawZones = boundSamplerTrack.samplerZones ?? [];
      const hydratedZones: ExtendedSamplerZone[] =
        rawZones.length > 0
          ? rawZones.map((z, idx) =>
              normalizeSamplerZone(z as ExtendedSamplerZone, idx, decoded.length, resolvedUrl || undefined),
            )
          : buildEqualZones(decoded, 8, resolvedUrl || undefined);

      const stripSamplePrefix = (rawName: string): string => {
        const upper = rawName.toUpperCase();
        return upper.startsWith('SAMPLE:') ? rawName.slice(7).trim() : rawName;
      };
      const resolvedName =
        boundDevSampleName ||
        boundFirstClip?.name ||
        stripSamplePrefix(boundSamplerTrack.name) ||
        'Sample';

      if (fileUrlRef.current && ownsObjectUrlRef.current && fileUrlRef.current !== resolvedUrl) {
        URL.revokeObjectURL(fileUrlRef.current);
      }
      ownsObjectUrlRef.current = ownsNewUrl;
      hydratedSigRef.current = sig;

      setFileName(resolvedName);
      setFileUrl(resolvedUrl);
      setSampleOpfsKey(resolvedOpfsKey);
      setSourceClipUrl(
        resolvedUrl && !resolvedUrl.startsWith('blob:') && !resolvedUrl.startsWith('data:')
          ? resolvedUrl
          : null,
      );
      setAudioBuffer(decoded);
      setPeaks(extractPeaksFromBuffer(decoded, 128));
      setZones(hydratedZones);
      setNumSlices(hydratedZones.length);

      syncZonesToTrack(
        boundSamplerTrack.id,
        hydratedZones,
        boundSamplerDev?.id,
        decoded,
        resolvedUrl,
      );
    })();

    return () => {
      cancelled = true;
    };
  }, [
    active,
    isModalOpen,
    boundSamplerTrack,
    boundSamplerDev,
    boundFirstClip,
    boundDevSampleUrl,
    boundDevOpfsKey,
    boundDevSampleName,
    syncZonesToTrack,
  ]);

  // Reliable waveform box measurement inside modal & inline containers (zero 0px canvas renders)
  useEffect(() => {
    if (!audioBuffer) return;
    let rafId = 0;
    let observer: ResizeObserver | null = null;

    const measure = () => {
      const el = waveBoxRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const parentW = el.parentElement?.getBoundingClientRect().width ?? 0;
      const nextW = Math.round(rect.width || el.clientWidth || parentW);
      const nextH = Math.round(rect.height || el.clientHeight || 64);
      if (nextW > 0 || nextH > 0) {
        setWaveSize((prev) =>
          prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH },
        );
      }
    };

    measure();
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(measure);
    }

    const el = waveBoxRef.current;
    if (el && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver((entries) => {
        const cr = entries[0]?.contentRect;
        const rect = el.getBoundingClientRect();
        const nextW = Math.round(cr?.width || rect.width || el.clientWidth || 0);
        const nextH = Math.round(cr?.height || rect.height || el.clientHeight || 64);
        if (nextW > 0 || nextH > 0) {
          setWaveSize((prev) =>
            prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH },
          );
        }
      });
      observer.observe(el);
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('resize', measure);
    }
    return () => {
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      observer?.disconnect();
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', measure);
      }
    };
  }, [isModalOpen, audioBuffer]);

  const choppableTracks = useMemo(
    () => tracks.filter((t) => t.clips.some((c) => Boolean(c.url))),
    [tracks],
  );
  const chopsPerPage = isMobile ? 4 : 6;
  const chopPageCount = Math.max(1, Math.ceil(choppableTracks.length / chopsPerPage));
  const safeChopPage = Math.max(0, Math.min(chopPage, chopPageCount - 1));
  const visibleChoppableTracks = useMemo(
    () =>
      choppableTracks.slice(
        safeChopPage * chopsPerPage,
        (safeChopPage + 1) * chopsPerPage,
      ),
    [choppableTracks, safeChopPage, chopsPerPage],
  );

  const effectiveZones = useMemo<ExtendedSamplerZone[]>(() => {
    if (!audioBuffer) return [];
    if (zones.length > 0) return zones;
    return buildEqualZones(audioBuffer, numSlices, fileUrl || undefined);
  }, [audioBuffer, zones, numSlices, fileUrl]);

  const effectiveSliceCount = effectiveZones.length || numSlices;
  const selectedZoneIdx = activeSlice !== null
    ? Math.max(0, Math.min(effectiveZones.length - 1, activeSlice))
    : 0;
  const selectedZone = effectiveZones[selectedZoneIdx] ?? null;

  const slicesPerPage = isMobile ? 4 : 8;
  const slicePageCount = Math.max(1, Math.ceil(effectiveSliceCount / slicesPerPage));
  const safeSlicePage = Math.max(0, Math.min(slicePage, slicePageCount - 1));
  const visibleSlices = useMemo(() => {
    const start = safeSlicePage * slicesPerPage;
    const end = Math.min(effectiveSliceCount, start + slicesPerPage);
    return Array.from({ length: Math.max(0, end - start) }, (_, i) => start + i);
  }, [safeSlicePage, slicesPerPage, effectiveSliceCount]);

  useEffect(
    () => () => {
      if (fileUrl && ownsObjectUrlRef.current) URL.revokeObjectURL(fileUrl);
    },
    [fileUrl],
  );

  const isGated = gate.status === 'caution' || gate.status === 'blocked';
  const isChecking = gate.status === 'checking' || importing;

  useEffect(() => {
    if (!audioBuffer) return;
    const targets = [canvasRef.current, isModalOpen ? modalCanvasRef.current : null].filter(
      (c): c is HTMLCanvasElement => Boolean(c),
    );
    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    const totalSamples = Math.max(1, audioBuffer.length);
    const boxRect = waveBoxRef.current?.getBoundingClientRect();

    const matchRange =
      gate.status === 'blocked' || gate.status === 'caution'
        ? (() => {
            const top = gate.scan.matches[0];
            const total = Math.max(0.01, audioBuffer.duration);
            if (!top) return { startFrac: 0, endFrac: 1 };
            const s = Math.max(0, Math.min(1, top.start / total));
            const e = Math.max(s + 0.05, Math.min(1, top.end / total));
            return { startFrac: s, endFrac: Math.min(1, e) };
          })()
        : null;

    for (const canvas of targets) {
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;

      const width = Math.max(
        160,
        Math.round(
          canvas.clientWidth ||
            boxRect?.width ||
            waveSize.width ||
            canvas.parentElement?.clientWidth ||
            320,
        ),
      );
      const height = Math.max(
        44,
        Math.round(canvas.clientHeight || boxRect?.height || waveSize.height || 64),
      );

      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const activeZone =
        !isGated && activeSlice !== null && effectiveZones[activeSlice]
          ? effectiveZones[activeSlice]
          : null;
      const activeStartFrac = activeZone ? activeZone.startSample / totalSamples : -1;
      const activeEndFrac = activeZone ? activeZone.endSample / totalSamples : -1;

      if (gate.status === 'blocked' && matchRange) {
        const rx = width * matchRange.startFrac;
        const rw = Math.max(4, width * (matchRange.endFrac - matchRange.startFrac));
        ctx.fillStyle = tokenAlpha('--danger', 0.22);
        ctx.fillRect(rx, 0, rw, height);
        ctx.strokeStyle = tokenAlpha('--danger', 0.85);
        ctx.lineWidth = 1;
        ctx.strokeRect(rx + 0.5, 0.5, Math.max(1, rw - 1), height - 1);
      } else if (gate.status === 'caution' && matchRange) {
        const rx = width * matchRange.startFrac;
        const rw = Math.max(4, width * (matchRange.endFrac - matchRange.startFrac));
        ctx.fillStyle = tokenAlpha('--amber', 0.14);
        ctx.fillRect(rx, 0, rw, height);
      } else if (activeZone) {
        ctx.save();
        ctx.globalAlpha = 0.18;
        ctx.fillStyle = theme.accent;
        ctx.fillRect(
          activeStartFrac * width,
          0,
          Math.max(2, (activeEndFrac - activeStartFrac) * width),
          height,
        );
        ctx.restore();
      }

      if (peaks.length > 0) {
        const barSpan = width / peaks.length;
        const barW = Math.max(1, barSpan - 1);
        const midY = height / 2;
        const maxH = height * 0.82;

        for (let i = 0; i < peaks.length; i++) {
          const amp = Math.max(0.08, Math.min(1, peaks[i] ?? 0));
          const h = amp * maxH;
          const x = i * barSpan;
          const frac = i / peaks.length;
          const inActiveZone =
            activeZone !== null && frac >= activeStartFrac && frac <= activeEndFrac;

          if (
            gate.status === 'blocked' &&
            matchRange &&
            frac >= matchRange.startFrac &&
            frac <= matchRange.endFrac
          ) {
            ctx.fillStyle = theme.error;
            ctx.globalAlpha = 0.94;
          } else if (gate.status === 'caution') {
            ctx.fillStyle = theme.warning;
            ctx.globalAlpha = 0.88;
          } else {
            ctx.fillStyle = inActiveZone ? theme.accent : theme.primary;
            ctx.globalAlpha = inActiveZone ? 0.96 : 0.72;
          }
          ctx.fillRect(x, midY - h / 2, barW, h);
        }
        ctx.globalAlpha = 1;
      }

      if (!isGated && effectiveZones.length > 1) {
        for (let i = 1; i < effectiveZones.length; i++) {
          const frac = effectiveZones[i].startSample / totalSamples;
          const x = Math.round(frac * width) + 0.5;
          const isDrag = draggingBoundary === i;
          ctx.strokeStyle = isDrag ? theme.accent : theme.warning;
          ctx.globalAlpha = isDrag ? 1 : 0.78;
          ctx.lineWidth = isDrag ? 1.5 : 1;
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, height);
          ctx.stroke();

          // Draggable top marker tab
          ctx.fillStyle = isDrag ? theme.accent : theme.warning;
          ctx.fillRect(x - 4, 0, 8, 7);
        }
        ctx.globalAlpha = 1;
      }
    }
  }, [
    audioBuffer,
    peaks,
    effectiveZones,
    activeSlice,
    draggingBoundary,
    waveSize.width,
    waveSize.height,
    theme,
    isModalOpen,
    gate,
    isGated,
  ]);

  const guideBufferRef = useRef(audioBuffer);
  guideBufferRef.current = audioBuffer;
  useGuideOwner({
    id: 'sample',
    scope: songId ?? 'loading',
    handles: (step) => active && step.owner === 'sample',
    prepare: ({ step }) =>
      !audioBuffer && step.id !== 'Q1'
        ? {
            retry: () => Boolean(guideBufferRef.current),
            target: 'sample.source',
            description: 'Add audio before choosing a slice or importing it.',
          }
        : {},
  });

  const handleResetSample = useCallback(
    (openPicker = false) => {
      cancelScan();
      stopSamplerPreview();
      if (boundSamplerTrack) {
        manualResetTrackRef.current = boundSamplerTrack.id;
      }
      hydratedSigRef.current = '';
      setPreviewing(false);
      setActiveSlice(null);
      setAudioBuffer(null);
      setPeaks([]);
      setZones([]);
      setFileUrl('');
      setFileName('');
      setSampleOpfsKey('');
      setSourceKind('upload');
      setSourceClipUrl(null);
      setGate({ status: 'idle' });
      setReportOpen(false);
      setImporting(false);
      if (openPicker) {
        fileInputRef.current?.click();
      }
    },
    [cancelScan, boundSamplerTrack],
  );

  const handleFileProcess = async (
    file: File | Blob,
    customName?: string,
    kind: 'upload' | 'mic' = 'upload',
  ) => {
    cancelScan();
    stopSamplerPreview();
    manualResetTrackRef.current = null;
    setPreviewing(false);
    setActiveSlice(null);
    setAudioBuffer(null);
    setPeaks([]);
    setZones([]);
    setSourceKind(kind);
    setSourceClipUrl(null);
    setGate({ status: 'idle' });
    setReportOpen(false);
    setImporting(false);

    const name = customName || (file instanceof File ? file.name : `sample-${Date.now()}.wav`);
    const opfsKey = `sampler:${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setFileName(name);
    setSampleOpfsKey(opfsKey);
    const objectUrl = URL.createObjectURL(file);
    ownsObjectUrlRef.current = true;
    setFileUrl(objectUrl);

    try {
      const decoded = await decodeAudioFile(file);
      const generatedPeaks = extractPeaksFromBuffer(decoded, 128);
      const initialZones = buildEqualZones(decoded, numSlices, objectUrl);
      setCachedDecodedAudioBuffer(objectUrl, decoded);
      setAudioBuffer(decoded);
      setPeaks(generatedPeaks);
      setZones(initialZones);
      setIsModalOpen(true);

      if (typeof file.arrayBuffer === 'function') {
        void file
          .arrayBuffer()
          .then((ab) => opfsStore.put(opfsKey, ab, file.type || 'audio/wav'))
          .catch((err) => {
            console.warn('[Sampler] Failed to cache uploaded sample:', err);
          });
      }

      if (boundSamplerTrack) {
        const dev = (boundSamplerTrack.devices ?? []).find((d) => d.kind === 'sampler');
        if (dev) {
          updateTrackDevice(boundSamplerTrack.id, dev.id, {
            params: {
              sampleUrl: objectUrl,
              sampleName: name,
              sampleOpfsKey: opfsKey,
              playbackMode: engineMode,
            },
          });
        }
        hydratedSigRef.current = `${boundSamplerTrack.id}|${boundSamplerTrack.clips[0]?.id ?? ''}|${objectUrl}|${opfsKey}`;
        syncZonesToTrack(boundSamplerTrack.id, initialZones, dev?.id, decoded, objectUrl);
      }
    } catch (err) {
      console.error('Audio decode error:', err);
      toast.error('Failed to decode audio data');
    }
  };

  const handleChopTrack = async (srcTrack: DAWTrack) => {
    const clip = srcTrack.clips.find((c) => Boolean(c.url));
    if (!clip || choppingTrackId) return;
    setChoppingTrackId(srcTrack.id);
    try {
      cancelScan();
      stopSamplerPreview();
      manualResetTrackRef.current = boundSamplerTrack ? boundSamplerTrack.id : null;
      setPreviewing(false);
      setActiveSlice(null);
      setGate({ status: 'idle' });
      setReportOpen(false);
      setImporting(false);

      let decoded =
        dawEngine.getClipAudioBuffer(srcTrack.id, clip.id) ??
        getCachedDecodedAudioBuffer(clip.url);
      if (!decoded) {
        const res = await fetch(clip.url);
        if (!res.ok) throw new Error(`Could not load ${srcTrack.name} audio`);
        const blob = await res.blob();
        decoded = await decodeAudioFile(blob);
      }

      setCachedDecodedAudioBuffer(clip.url, decoded);
      const initialZones = buildEqualZones(decoded, numSlices, clip.url);
      ownsObjectUrlRef.current = false;
      setSourceKind('chop');
      setSourceClipUrl(clip.url);
      setFileUrl(clip.url);
      setFileName(`${srcTrack.name} stem`);
      setSampleOpfsKey('');
      setAudioBuffer(decoded);
      setPeaks(extractPeaksFromBuffer(decoded, 128));
      setZones(initialZones);
      toast.success(`Loaded ${srcTrack.name} into slicer (${initialZones.length} slices)`);
    } catch (err) {
      toast.error(sanitizeUiError(err, `Could not chop ${srcTrack.name}`));
    } finally {
      setChoppingTrackId(null);
    }
  };

  const handleToggleVoiceRecord = async () => {
    if (isRecordingRef.current) {
      isRecordingRef.current = false;
      setIsRecording(false);
      try {
        dspHost.setCaptureActive(false);
      } catch (err) {
        console.warn('[Sampler] setCaptureActive(false) failed while stopping capture:', err);
      }
      captureUnsubRef.current?.();
      captureUnsubRef.current = null;

      const leftChunks = captureLeftRef.current;
      const rightChunks = captureRightRef.current;
      const totalFrames = captureFramesRef.current;
      const sr = Math.max(8000, Math.round(captureSampleRateRef.current || dspHost.sampleRate || 48000));
      captureLeftRef.current = [];
      captureRightRef.current = [];
      captureFramesRef.current = 0;

      if (totalFrames <= 0 || leftChunks.length === 0) {
        toast.error('No audio captured. Check microphone input.');
        return;
      }

      const mergedL = new Float32Array(totalFrames);
      const mergedR = new Float32Array(totalFrames);
      let offset = 0;
      for (let i = 0; i < leftChunks.length; i++) {
        const l = leftChunks[i];
        const r = rightChunks[i] ?? l;
        const n = Math.min(l.length, r.length, totalFrames - offset);
        if (n <= 0) break;
        mergedL.set(l.subarray(0, n), offset);
        mergedR.set(r.subarray(0, n), offset);
        offset += n;
      }

      const usedFrames = Math.max(1, offset);
      const finalL = usedFrames === totalFrames ? mergedL : mergedL.subarray(0, usedFrames);
      const finalR = usedFrames === totalFrames ? mergedR : mergedR.subarray(0, usedFrames);

      let isStereo = false;
      for (let i = 0; i < usedFrames; i += 8) {
        if (Math.abs(finalL[i] - finalR[i]) > 1e-6) {
          isStereo = true;
          break;
        }
      }

      const capturedBuffer = createStereoAudioBuffer(finalL, finalR, sr);
      const wavChannels = isStereo ? [finalL, finalR] : [finalL];
      const wavBlob = dawEngine.encodeWavBlob(wavChannels, sr, usedFrames, false);
      const objectUrl = URL.createObjectURL(wavBlob);
      const captureName = `Voice Capture ${new Date().toLocaleTimeString()}`;
      const opfsKey = `sampler:capture-${Date.now()}`;

      cancelScan();
      stopSamplerPreview();
      manualResetTrackRef.current = null;
      setPreviewing(false);
      setActiveSlice(null);
      setSourceKind('mic');
      setSourceClipUrl(null);
      setGate({ status: 'idle' });
      setReportOpen(false);
      setImporting(false);

      if (fileUrlRef.current && ownsObjectUrlRef.current) {
        URL.revokeObjectURL(fileUrlRef.current);
      }
      ownsObjectUrlRef.current = true;
      setFileName(captureName);
      setFileUrl(objectUrl);
      setSampleOpfsKey(opfsKey);
      setCachedDecodedAudioBuffer(objectUrl, capturedBuffer);

      const generatedPeaks = extractPeaksFromBuffer(capturedBuffer, 128);
      const initialZones = buildEqualZones(capturedBuffer, numSlices, objectUrl);
      setAudioBuffer(capturedBuffer);
      setPeaks(generatedPeaks);
      setZones(initialZones);
      setIsModalOpen(true);

      if (typeof wavBlob.arrayBuffer === 'function') {
        void wavBlob
          .arrayBuffer()
          .then((ab) => opfsStore.put(opfsKey, ab, 'audio/wav'))
          .catch((err) => {
            console.warn('[Sampler] Failed to cache captured audio:', err);
          });
      }

      if (boundSamplerTrack) {
        const dev = (boundSamplerTrack.devices ?? []).find((d) => d.kind === 'sampler');
        if (dev) {
          updateTrackDevice(boundSamplerTrack.id, dev.id, {
            params: {
              sampleUrl: objectUrl,
              sampleName: captureName,
              sampleOpfsKey: opfsKey,
              playbackMode: engineMode,
            },
          });
        }
        hydratedSigRef.current = `${boundSamplerTrack.id}|${boundSamplerTrack.clips[0]?.id ?? ''}|${objectUrl}|${opfsKey}`;
        syncZonesToTrack(boundSamplerTrack.id, initialZones, dev?.id, capturedBuffer, objectUrl);
      }

      toast.success('Lossless audio captured');
      return;
    }

    try {
      await dawEngine.init();
      const micConnected =
        typeof dspHost.ensureMicInputConnected === 'function'
          ? await dspHost.ensureMicInputConnected()
          : false;
      if (dspHost.hasWorklet && !micConnected) {
        toast.error('Microphone access denied or unavailable');
        return;
      }

      captureLeftRef.current = [];
      captureRightRef.current = [];
      captureFramesRef.current = 0;
      captureSampleRateRef.current = Math.max(8000, Math.round(dspHost.sampleRate || 48000));
      captureUnsubRef.current?.();
      captureUnsubRef.current = dspHost.subscribeCaptureChunks((left, right) => {
        if (!isRecordingRef.current) return;
        const len = Math.min(left.length, right.length);
        if (len <= 0) return;
        captureLeftRef.current.push(new Float32Array(left.subarray(0, len)));
        captureRightRef.current.push(new Float32Array(right.subarray(0, len)));
        captureFramesRef.current += len;
      });
      isRecordingRef.current = true;
      setIsRecording(true);
      dspHost.setCaptureActive(true);
      toast.info('Capturing lossless audio...');
    } catch (err: unknown) {
      isRecordingRef.current = false;
      setIsRecording(false);
      captureUnsubRef.current?.();
      captureUnsubRef.current = null;
      toast.error(sanitizeUiError(err, 'Microphone access denied or unavailable'));
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      void handleFileProcess(e.dataTransfer.files[0], undefined, 'upload');
    }
  };

  const handlePreviewSample = useCallback(
    (sliceIdx?: number) => {
      if (!audioBuffer) {
        if (isPlaying) {
          dawEngine.pauseTransport();
          return;
        }
        void dawEngine.init().catch((err) => {
          console.warn('[Sampler] Audio engine init failed:', err);
        });
        void dawEngine.startTransport(false);
        return;
      }
      if (sliceIdx === undefined && previewing) {
        stopSamplerPreview();
        return;
      }

      stopSamplerPreview();
      const seq = previewSeqRef.current;

      const isSliceTrigger = sliceIdx !== undefined;
      if (isSliceTrigger) {
        setActiveSlice(sliceIdx);
      }

      const resolvedZone: ExtendedSamplerZone = isSliceTrigger
        ? (effectiveZones[sliceIdx] ?? effectiveZones[0] ?? {
            id: 'zone-preview',
            name: 'Preview',
            url: fileUrl || undefined,
            startSample: 0,
            endSample: audioBuffer.length,
            rootNote: 60,
            lowKey: 60,
            highKey: 60,
            lowVel: 0,
            highVel: 1,
            gainDb: 0,
            pan: 0,
            loopMode: 'off',
            playMode: 'oneshot',
          })
        : activeSlice !== null && effectiveZones[activeSlice]
          ? effectiveZones[activeSlice]
          : {
              id: 'zone-full-preview',
              name: fileName || 'Sample',
              url: fileUrl || undefined,
              startSample: 0,
              endSample: audioBuffer.length,
              rootNote: selectedZone?.rootNote ?? 60,
              lowKey: 0,
              highKey: 127,
              lowVel: 0,
              highVel: 1,
              gainDb: selectedZone?.gainDb ?? 0,
              pan: selectedZone?.pan ?? 0,
              loopMode: selectedZone?.loopMode ?? 'off',
              playMode: selectedZone ? resolveZonePlayMode(selectedZone) : 'oneshot',
            };

      const useFullDraftPreview = !isSliceTrigger && activeSlice === null;
      const playTrackId = useFullDraftPreview || !boundSamplerTrack
        ? DRAFT_SAMPLER_PREVIEW_ID
        : boundSamplerTrack.id;
      const playMode = resolveZonePlayMode(resolvedZone);
      const triggerMidi = Math.max(0, Math.min(127, Math.round(resolvedZone.rootNote ?? 60)));
      const loVel =
        typeof resolvedZone.lowVel === 'number' && Number.isFinite(resolvedZone.lowVel)
          ? Math.max(0, Math.min(1, resolvedZone.lowVel))
          : 0;
      const hiVel =
        typeof resolvedZone.highVel === 'number' && Number.isFinite(resolvedZone.highVel)
          ? Math.max(loVel, Math.min(1, resolvedZone.highVel))
          : 1;
      const triggerVel =
        loVel > 0.001 || hiVel < 0.999
          ? Math.max(0.05, Math.min(1, (loVel + hiVel) * 0.5))
          : 0.9;
      const triggerPan = Math.max(
        -1,
        Math.min(1, Number.isFinite(resolvedZone.pan) ? resolvedZone.pan : 0),
      );
      const sr = Math.max(1, audioBuffer.sampleRate || dspHost.sampleRate || 48000);
      const sliceDurationSec = Math.max(
        0.04,
        (Math.max(1, resolvedZone.endSample - resolvedZone.startSample)) / sr,
      );

      const dispatchWasmPreview = () => {
        if (previewSeqRef.current !== seq) return;
        const buf = audioBufferRef.current;
        if (!buf) return;

        const samplerParams = {
          attack,
          decay,
          sustain,
          release,
          playbackMode: engineMode,
          grainMs,
          density,
          jitter,
          detune,
          spread,
        };

        if (playTrackId === DRAFT_SAMPLER_PREVIEW_ID) {
          dawEngine.updateTrackDevices(playTrackId, [
            {
              id: `${DRAFT_SAMPLER_PREVIEW_ID}:sampler`,
              kind: 'sampler',
              name: 'Sampler',
              enabled: true,
              bypassed: false,
              params: samplerParams,
            },
          ]);
          dspHost.setTrackMixer(playTrackId, { volume: 1, mute: false, solo: false });
          let clipId = 0;
          if (typeof dspHost.uploadClip === 'function') {
            try {
              clipId = dspHost.uploadClip(
                `sampler:${playTrackId}`,
                fileUrlRef.current || `sampler:${playTrackId}`,
                buf,
              ).clipId;
            } catch (err) {
              console.warn('[Sampler] Draft uploadClip deferred:', err);
            }
          }
          const zonesToUpload = useFullDraftPreview ? [resolvedZone] : effectiveZones;
          const { configs, fullVelPingPongIndices } = buildSamplerZoneConfigs(
            playTrackId,
            zonesToUpload,
            clipId,
            sr,
            buf,
          );
          if (typeof dspHost.setSamplerZones === 'function') {
            dspHost.setSamplerZones(playTrackId, configs);
          }
          if (typeof dspHost.setSamplerZone === 'function') {
            for (const idx of fullVelPingPongIndices) {
              const z = zonesToUpload[idx];
              if (!z) continue;
              dspHost.setSamplerZone(
                playTrackId,
                idx,
                { ...z, clipId: z.clipId ?? clipId },
                `${DRAFT_SAMPLER_PREVIEW_ID}:sampler`,
              );
            }
          }
        } else if (boundSamplerTrack) {
          const dev = (boundSamplerTrack.devices ?? []).find((d) => d.kind === 'sampler');
          if (dev) {
            const nextDevices = (boundSamplerTrack.devices ?? []).map((d) =>
              d.id === dev.id ? { ...d, enabled: true, bypassed: false, params: { ...d.params, ...samplerParams } } : d,
            );
            dawEngine.updateTrackDevices(boundSamplerTrack.id, nextDevices);
          }
          const activeZones =
            zonesRef.current.length > 0
              ? zonesRef.current
              : buildEqualZones(buf, numSlices, fileUrlRef.current || undefined);
          syncZonesToTrack(boundSamplerTrack.id, activeZones, dev?.id, buf, fileUrlRef.current);
        }

        if (typeof dspHost.triggerSamplerNote === 'function') {
          dspHost.triggerSamplerNote(playTrackId, triggerMidi, triggerVel, triggerPan);
        }

        let autoReleaseTimer: ReturnType<typeof setTimeout> | null = null;
        if (playMode === 'oneshot') {
          const releaseWaitMs = Math.max(
            180,
            Math.min(30_000, Math.round((sliceDurationSec + release) * 1000)),
          );
          autoReleaseTimer = setTimeout(() => {
            if (previewSeqRef.current !== seq) return;
            if (typeof dspHost.releaseSamplerNote === 'function') {
              try {
                dspHost.releaseSamplerNote(playTrackId, triggerMidi);
              } catch (err) {
                console.warn('[Sampler] Auto-release failed:', err);
              }
            }
            activePreviewRef.current = null;
            setPreviewing(false);
          }, releaseWaitMs);
        }

        activePreviewRef.current = {
          trackId: playTrackId,
          midi: triggerMidi,
          timer: autoReleaseTimer,
        };
      };

      setPreviewing(true);
      if (dspHost.isReady) {
        void dawEngine.resumeAudioContext().catch((err) => {
          console.warn('[Sampler] resumeAudioContext failed:', err);
        });
        dispatchWasmPreview();
      } else {
        const initPromise = dawEngine.init();
        if (initPromise && typeof initPromise.then === 'function') {
          void initPromise
            .then(() => {
              void dawEngine.resumeAudioContext().catch((err) => {
                console.warn('[Sampler] resumeAudioContext failed after init:', err);
              });
              dispatchWasmPreview();
            })
            .catch((err) => {
              console.warn('[Sampler] Engine init failed during preview:', err);
              if (previewSeqRef.current === seq) setPreviewing(false);
            });
        } else {
          dispatchWasmPreview();
        }
      }
    },
    [
      fileUrl,
      fileName,
      audioBuffer,
      isPlaying,
      previewing,
      effectiveZones,
      selectedZone,
      activeSlice,
      numSlices,
      boundSamplerTrack,
      attack,
      decay,
      sustain,
      release,
      engineMode,
      syncZonesToTrack,
      stopSamplerPreview,
    ],
  );

  const handleReleaseGatePreview = useCallback(
    (sliceIdx: number) => {
      const zone = effectiveZones[sliceIdx];
      if (resolveZonePlayMode(zone) !== 'gate') return;
      stopSamplerPreview();
      if (boundSamplerTrack && zone && typeof dspHost.releaseSamplerNote === 'function') {
        try {
          dspHost.releaseSamplerNote(boundSamplerTrack.id, zone.rootNote);
        } catch (err) {
          console.warn('[Sampler] Gate release failed:', err);
        }
      }
    },
    [effectiveZones, boundSamplerTrack, stopSamplerPreview],
  );

  const handleAddNewSamplerTrack = useCallback(() => {
    stopSamplerPreview();
    const created = addInstrumentTrack('sampler');
    setSelectedTrackId(created.id);
    prevBoundTrackIdRef.current = created.id;
    manualResetTrackRef.current = null;
    hydratedSigRef.current = '';
    setAudioBuffer(null);
    setFileName('');
    setFileUrl('');
    setSampleOpfsKey('');
    setPeaks([]);
    setZones([]);
    setActiveSlice(null);
    setGate({ status: 'idle' });
    setIsModalOpen(true);
    toast.success(`Created ${created.name} track`);
  }, [addInstrumentTrack, setSelectedTrackId, stopSamplerPreview]);

  const handleAutoSlice = useCallback(() => {
    if (!audioBuffer) return;
    const detected = detectTransientZones(audioBuffer, 16, fileUrl || undefined);
    setZones(detected);
    setNumSlices(detected.length);
    setActiveSlice(0);
    setSlicePage(0);
    if (boundSamplerTrack) {
      const dev = (boundSamplerTrack.devices ?? []).find((d) => d.kind === 'sampler');
      syncZonesToTrack(boundSamplerTrack.id, detected, dev?.id, audioBuffer, fileUrl);
    }
    toast.success(`Detected ${detected.length} transient zones`);
  }, [audioBuffer, fileUrl, boundSamplerTrack, syncZonesToTrack]);

  const handleSetSliceCount = useCallback(
    (count: number) => {
      setNumSlices(count);
      setActiveSlice(null);
      setSlicePage(0);
      if (audioBuffer) {
        const nextZones = buildEqualZones(audioBuffer, count, fileUrl || undefined);
        setZones(nextZones);
        if (boundSamplerTrack) {
          const dev = (boundSamplerTrack.devices ?? []).find((d) => d.kind === 'sampler');
          syncZonesToTrack(boundSamplerTrack.id, nextZones, dev?.id, audioBuffer, fileUrl);
        }
      }
    },
    [audioBuffer, fileUrl, boundSamplerTrack, syncZonesToTrack],
  );

  const updateSelectedZone = useCallback(
    (partial: Partial<ExtendedSamplerZone>) => {
      if (!audioBuffer) return;
      const base = zonesRef.current.length > 0
        ? zonesRef.current
        : buildEqualZones(audioBuffer, numSlices, fileUrl || undefined);
      const idx = Math.max(0, Math.min(base.length - 1, selectedZoneIdx));
      const next = base.map((z, i) => {
        if (i !== idx) return z;
        const merged: ExtendedSamplerZone = { ...z, ...partial };
        if (partial.playMode !== undefined) {
          merged.loopMode = playModeToLoopMode(partial.playMode);
        } else if (partial.loopMode !== undefined) {
          const norm = normalizeLoopMode(partial.loopMode);
          merged.loopMode = norm;
          merged.playMode =
            norm === 'pingpong'
              ? 'pingpong'
              : norm === 'forward'
                ? 'loop'
                : resolveZonePlayMode(z) === 'gate'
                  ? 'gate'
                  : 'oneshot';
        }
        if (merged.lowKey > merged.highKey) {
          if (partial.lowKey !== undefined) merged.highKey = merged.lowKey;
          else merged.lowKey = merged.highKey;
        }
        let loV = Math.max(0, Math.min(1, merged.lowVel ?? 0));
        let hiV = Math.max(0, Math.min(1, merged.highVel ?? 1));
        if (loV > hiV) {
          if (partial.lowVel !== undefined) hiV = loV;
          else loV = hiV;
        }
        merged.lowVel = loV;
        merged.highVel = hiV;
        return merged;
      });
      setZones(next);
      if (boundSamplerTrack) {
        const dev = (boundSamplerTrack.devices ?? []).find((d) => d.kind === 'sampler');
        syncZonesToTrack(boundSamplerTrack.id, next, dev?.id, audioBuffer, fileUrl);
      }
    },
    [audioBuffer, numSlices, fileUrl, selectedZoneIdx, boundSamplerTrack, syncZonesToTrack],
  );

  const handleAddVelocityLayer = useCallback(() => {
    if (!audioBuffer) return;
    const base =
      zonesRef.current.length > 0
        ? zonesRef.current
        : buildEqualZones(audioBuffer, numSlices, fileUrl || undefined);
    if (base.length >= 16) {
      toast.info('Maximum 16 zones reached');
      return;
    }
    const idx = Math.max(0, Math.min(base.length - 1, selectedZoneIdx));
    const source = base[idx];
    const srcLo = velNormToMidi(source.lowVel, 0);
    const srcHi = velNormToMidi(source.highVel, 127);
    const splitMid = Math.max(srcLo + 1, Math.min(126, Math.floor((srcLo + srcHi) / 2)));

    const updatedSource: ExtendedSamplerZone = {
      ...source,
      lowVel: velMidiToNorm(srcLo),
      highVel: velMidiToNorm(srcHi > srcLo + 1 ? splitMid : srcHi),
    };
    const newLayer: ExtendedSamplerZone = {
      ...source,
      id: `zone-vel-${Date.now()}-${base.length + 1}`,
      name: `${source.name || `Slice ${idx + 1}`} L2`,
      lowVel: velMidiToNorm(srcHi > srcLo + 1 ? splitMid + 1 : 64),
      highVel: velMidiToNorm(srcHi > srcLo + 1 ? srcHi : 127),
      gainDb: Math.min(12, Math.round(((source.gainDb ?? 0) + 2) * 10) / 10),
    };

    const next = [...base];
    next[idx] = updatedSource;
    next.splice(idx + 1, 0, newLayer);
    const newIdx = idx + 1;

    setZones(next);
    setNumSlices(next.length);
    setActiveSlice(newIdx);
    setSlicePage(Math.floor(newIdx / slicesPerPage));
    if (boundSamplerTrack) {
      const dev = (boundSamplerTrack.devices ?? []).find((d) => d.kind === 'sampler');
      syncZonesToTrack(boundSamplerTrack.id, next, dev?.id, audioBuffer, fileUrl);
    }
    toast.success(`Added velocity layer on ${midiToLabel(source.lowKey)}–${midiToLabel(source.highKey)}`);
  }, [audioBuffer, numSlices, fileUrl, selectedZoneIdx, slicesPerPage, boundSamplerTrack, syncZonesToTrack]);

  const handleRemoveZone = useCallback(
    (removeIdx: number) => {
      if (!audioBuffer) return;
      const base =
        zonesRef.current.length > 0
          ? zonesRef.current
          : buildEqualZones(audioBuffer, numSlices, fileUrl || undefined);
      if (base.length <= 1) return;
      const next = base.filter((_, i) => i !== removeIdx);
      const nextSelected = Math.max(0, Math.min(next.length - 1, removeIdx - 1));
      setZones(next);
      setNumSlices(next.length);
      setActiveSlice(nextSelected);
      setSlicePage(Math.floor(nextSelected / slicesPerPage));
      if (boundSamplerTrack) {
        const dev = (boundSamplerTrack.devices ?? []).find((d) => d.kind === 'sampler');
        syncZonesToTrack(boundSamplerTrack.id, next, dev?.id, audioBuffer, fileUrl);
      }
    },
    [audioBuffer, numSlices, fileUrl, slicesPerPage, boundSamplerTrack, syncZonesToTrack],
  );

  const handleWavePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!audioBuffer) return;
      if (isGated) {
        handlePreviewSample();
        return;
      }
      const rect = e.currentTarget.getBoundingClientRect();
      const width = Math.max(1, rect.width);
      const px = e.clientX - rect.left;
      const totalSamples = Math.max(1, audioBuffer.length);
      const currentZones = effectiveZones;

      // Hit-test interior slice markers within ±8px for dragging
      let hitBoundary = -1;
      let bestDist = 9;
      for (let i = 1; i < currentZones.length; i++) {
        const mx = (currentZones[i].startSample / totalSamples) * width;
        const dist = Math.abs(px - mx);
        if (dist < bestDist) {
          bestDist = dist;
          hitBoundary = i;
        }
      }

      if (hitBoundary > 0) {
        e.preventDefault();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        dragBoundaryRef.current = { idx: hitBoundary, moved: false };
        setDraggingBoundary(hitBoundary);
        return;
      }

      // Click inside zone selects and auditions it
      const clickedSample = Math.max(0, Math.min(totalSamples - 1, (px / width) * totalSamples));
      const zoneIdx = currentZones.findIndex(
        (z, i) =>
          clickedSample >= z.startSample &&
          (clickedSample < z.endSample || i === currentZones.length - 1),
      );
      handlePreviewSample(zoneIdx >= 0 ? zoneIdx : 0);
    },
    [audioBuffer, isGated, effectiveZones, handlePreviewSample],
  );

  const handleWavePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragBoundaryRef.current;
      if (!drag || !audioBuffer) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const width = Math.max(1, rect.width);
      const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / width));
      const totalSamples = Math.max(1, audioBuffer.length);
      const minGap = Math.max(4, Math.round(totalSamples * 0.015));

      drag.moved = true;
      setZones((prev) => {
        const list = prev.length > 0 ? prev : buildEqualZones(audioBuffer, numSlices, fileUrl || undefined);
        const bIdx = drag.idx;
        if (bIdx <= 0 || bIdx >= list.length) return list;
        const minS = list[bIdx - 1].startSample + minGap;
        const maxS = list[bIdx].endSample - minGap;
        if (minS >= maxS) return list;
        const nextSample = Math.max(minS, Math.min(maxS, Math.round(frac * totalSamples)));
        return list.map((z, i) => {
          if (i === bIdx - 1) return { ...z, endSample: nextSample };
          if (i === bIdx) return { ...z, startSample: nextSample };
          return z;
        });
      });
    },
    [audioBuffer, numSlices, fileUrl],
  );

  const handleWavePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragBoundaryRef.current;
      if (!drag) return;
      e.currentTarget.releasePointerCapture?.(e.pointerId);
      dragBoundaryRef.current = null;
      setDraggingBoundary(null);
      if (drag.moved && boundSamplerTrack) {
        const dev = (boundSamplerTrack.devices ?? []).find((d) => d.kind === 'sampler');
        syncZonesToTrack(boundSamplerTrack.id, zonesRef.current, dev?.id, audioBuffer, fileUrl);
      }
    },
    [boundSamplerTrack, syncZonesToTrack, audioBuffer, fileUrl],
  );

  const completeDawImport = useCallback(
    async (
      clipUrl: string,
      customToast?: string,
      options?: { applyLocalBuffer?: boolean },
    ) => {
      if (!audioBuffer) return;
      const currentZones =
        zonesRef.current.length > 0
          ? zonesRef.current
          : buildEqualZones(audioBuffer, numSlices, clipUrl);
      const totalSamples = Math.max(1, audioBuffer.length);
      const sliced = currentZones.length > 1 && activeSlice !== null && Boolean(currentZones[activeSlice]);
      const chosenZone = sliced ? currentZones[activeSlice] : null;
      const offset = chosenZone
        ? (chosenZone.startSample / totalSamples) * audioBuffer.duration
        : 0;
      const duration = chosenZone
        ? Math.max(0.02, ((chosenZone.endSample - chosenZone.startSample) / totalSamples) * audioBuffer.duration)
        : audioBuffer.duration;
      const trackName = `SAMPLE: ${stripExtension(fileName)}`;
      const newTrack = addTrack('sample', trackName);
      const clip: DAWClip = {
        id: `clip-${crypto.randomUUID()}`,
        name: sliced && activeSlice !== null ? `${fileName} (Slice ${activeSlice + 1})` : fileName,
        url: clipUrl,
        startTime: 0,
        duration,
        offset,
        peaks: sliced
          ? peaks.slice(
              Math.floor((offset / audioBuffer.duration) * peaks.length),
              Math.floor(((offset + duration) / audioBuffer.duration) * peaks.length),
            )
          : peaks,
      };
      addClip(newTrack.id, clip);
      const dev = addTrackDevice(newTrack.id, 'sampler');
      updateTrackDevice(newTrack.id, dev.id, {
        params: {
          attack,
          decay,
          sustain,
          release,
          playbackMode: engineMode,
          grainMs,
          density,
          jitter,
          detune,
          spread,
          sampleUrl: clipUrl,
          sampleName: fileName,
          ...(sampleOpfsKey ? { sampleOpfsKey } : {}),
        },
      });

      setCachedDecodedAudioBuffer(clipUrl, audioBuffer);
      const resolvedZones = currentZones.map((z) => ({ ...z, url: clipUrl }));
      hydratedSigRef.current = `${newTrack.id}|${clip.id}|${clipUrl}|${sampleOpfsKey}`;
      syncZonesToTrack(newTrack.id, resolvedZones, dev.id, audioBuffer, clipUrl);

      if (options?.applyLocalBuffer && typeof dawEngine.applyAudioBufferToClip === 'function') {
        await dawEngine.applyAudioBufferToClip(newTrack.id, clip.id, audioBuffer);
      } else {
        await dawEngine.loadClip(newTrack.id, clip.id, clipUrl, 0, offset, duration);
      }

      dawEngine.stopAuditionTake();
      setPreviewing(false);
      setGate({ status: 'idle' });
      setReportOpen(false);
      setIsModalOpen(false);
      toast.success(customToast ?? `Imported sample into track "${trackName}"`);
      onImportComplete?.(newTrack.id);
    },
    [
      audioBuffer,
      numSlices,
      activeSlice,
      fileName,
      addTrack,
      peaks,
      addClip,
      addTrackDevice,
      updateTrackDevice,
      attack,
      decay,
      sustain,
      release,
      engineMode,
      sampleOpfsKey,
      syncZonesToTrack,
      onImportComplete,
    ],
  );

  const handleImportToDaw = async () => {
    if (!audioBuffer || !fileUrl || importing || gate.status === 'checking') return;

    // Lossless local microphone capture bypasses remote upload & fingerprint scan
    if (sourceKind === 'mic') {
      setImporting(true);
      try {
        await completeDawImport(
          fileUrl,
          `Captured "${stripExtension(fileName)}" losslessly`,
          { applyLocalBuffer: true },
        );
      } catch (error) {
        toast.error(sanitizeError(error, 'Could not import sample.'));
      } finally {
        setImporting(false);
      }
      return;
    }

    if (canBypassScan(sourceKind, sourceClipUrl)) {
      setImporting(true);
      try {
        await completeDawImport(sourceClipUrl, `Chopped "${stripExtension(fileName)}" to track`);
      } catch (error) {
        toast.error(sanitizeError(error, 'Could not import sample.'));
      } finally {
        setImporting(false);
      }
      return;
    }

    if (!songId) {
      toast.error('Open a song before importing a sample.');
      return;
    }

    cancelScan();
    const controller = new AbortController();
    scanAbortRef.current = controller;
    setImporting(true);
    setGate({ status: 'checking' });

    try {
      const userAddress = await resolveUserAddress();
      const channels = Array.from({ length: audioBuffer.numberOfChannels }, (_, index) =>
        audioBuffer.getChannelData(index),
      );
      const wav = dawEngine.encodeWavBlob(channels, audioBuffer.sampleRate, audioBuffer.length);
      const uploaded = await uploadSample(songId, wav, fileName || 'sample.wav', {
        userAddress,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;

      const initial = resolveUploadOutcome(uploaded);
      if (initial.action === 'import') {
        await completeDawImport(initial.url, initial.exempt ? 'One-shot imported' : undefined);
        return;
      }
      if (initial.action === 'gate') {
        setGate(initial.gate);
        return;
      }
      if (initial.action === 'error') {
        setGate({ status: 'idle' });
        toast.error(initial.message);
        return;
      }

      setGate({ status: 'checking', scanId: initial.scanId });
      const settled: { value: Outcome | null } = { value: null };
      await watchSampleScan(
        initial.scanId,
        controller.signal,
        (event) => {
          const next = resolveEventOutcome(initial.scanId, event);
          if (!next) return false;
          settled.value = next;
          return true;
        },
        { userAddress },
      );
      if (controller.signal.aborted) return;

      const resolved = settled.value;
      if (!resolved) {
        setGate({ status: 'idle' });
        toast.error('Sample verification ended unexpectedly.');
        return;
      }

      if (resolved.action === 'import') {
        await completeDawImport(resolved.url, resolved.exempt ? 'One-shot imported' : undefined);
        return;
      }
      if (resolved.action === 'gate') {
        setGate(resolved.gate);
        return;
      }
      if (resolved.action === 'error') {
        setGate({ status: 'idle' });
        toast.error(resolved.message);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setGate({ status: 'idle' });
        toast.error(sanitizeError(error, 'Could not import sample.'));
      }
    } finally {
      if (scanAbortRef.current === controller) {
        scanAbortRef.current = null;
      }
      setImporting(false);
    }
  };

  const handleCaptureAsVoice = () => {
    if (!audioBuffer || !onCaptureVoice) return;
    const channels = Array.from({ length: audioBuffer.numberOfChannels }, (_, index) =>
      audioBuffer.getChannelData(index),
    );
    const wav = dawEngine.encodeWavBlob(channels, audioBuffer.sampleRate, audioBuffer.length);
    const rawFileName = fileName || 'sampler-vocal';
    const lastDot = rawFileName.lastIndexOf('.');
    const baseName = lastDot > 0 ? rawFileName.slice(0, lastDot) : rawFileName;
    const file = new File([wav], `${baseName}.wav`, { type: 'audio/wav' });
    onCaptureVoice({
      file,
      name: baseName,
      durationSec: audioBuffer.duration,
      sourceKind,
      isChopFromSong: canBypassScan(sourceKind, sourceClipUrl),
      sourceClipUrl,
    });
  };

  const isPreviewActive = audioBuffer ? previewing : isPlaying;
  const blockedMatchSummary = useMemo(
    () => (gate.status === 'blocked' ? formatMatchSummary(gate.scan) : ''),
    [gate],
  );

  const renderSamplerContent = (inModal = false) => (
    <>
      <div className="sample-toolbar-row">
        <div className="wb-sampler-left-meta">
          {!inModal && (
            <LayerPreviewButton
              isPlaying={isPreviewActive}
              onToggle={() => handlePreviewSample()}
              compact={isMobile}
              tooltip="Preview layer"
            />
          )}
          {audioBuffer ? (
            <span className="sample-file-name">
              {fileName} ({audioBuffer.duration.toFixed(1)}s)
            </span>
          ) : choppableTracks.length > 0 ? (
            <div className="wb-chop-row">
              <span className="wb-chop-lbl">
                <Scissors size={11} /> CHOP:
              </span>
              {visibleChoppableTracks.map((t) => (
                <Tooltip
                  key={t.id}
                  title={`Chop ${t.name}`}
                  description={`Load ${t.name} audio into the slice pads`}
                >
                  <button
                    type="button"
                    className="wb-preset-pill"
                    style={
                      {
                        '--ch-color': t.id === 'master' ? tokenColor('--mint') : getStemColor(t.name),
                      } as React.CSSProperties
                    }
                    disabled={choppingTrackId !== null}
                    onClick={() => void handleChopTrack(t)}
                  >
                    {choppingTrackId === t.id ? '...' : formatTrackBadgeCode(t)}
                  </button>
                </Tooltip>
              ))}
              {chopPageCount > 1 && (
                <div className="wb-pager-inline">
                  <button
                    type="button"
                    className="wb-btn-xs"
                    disabled={safeChopPage <= 0}
                    aria-label="Previous tracks to chop"
                    onClick={() => setChopPage((p) => Math.max(0, p - 1))}
                  >
                    <ChevronLeft size={10} />
                  </button>
                  <span className="wb-pager-txt">
                    {safeChopPage + 1}/{chopPageCount}
                  </span>
                  <button
                    type="button"
                    className="wb-btn-xs"
                    disabled={safeChopPage >= chopPageCount - 1}
                    aria-label="Next tracks to chop"
                    onClick={() => setChopPage((p) => Math.min(chopPageCount - 1, p + 1))}
                  >
                    <ChevronRight size={10} />
                  </button>
                </div>
              )}
            </div>
          ) : (
            <span className="wb-muted-tag">DROP · RECORD · SLICE</span>
          )}
        </div>

        <div className="sample-header-actions">
          {audioBuffer && !isGated && (
            <>
              <Tooltip title="Auto-Slice Transients" description="Detect attack transients and split into up to 16 playable zones">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={isChecking}
                  onClick={handleAutoSlice}
                >
                  <Sparkles size={12} />
                  <span className="daw-btn-label">AUTO</span>
                </Button>
              </Tooltip>

              <Tooltip title="Slice Count" description="Split the loaded sample into equal playable zones">
                <Select
                  value={String(effectiveSliceCount)}
                  onValueChange={(v) => handleSetSliceCount(parseInt(v, 10))}
                >
                  <SelectTrigger
                    className="toolbox-text-input toolbox-select-compact select-field-trigger"
                    aria-label="Slice count"
                    data-guide="sample.slices"
                    disabled={isChecking}
                  >
                    <span>{effectiveSliceCount} SLICES</span>
                    <ChevronDown size={11} aria-hidden="true" />
                  </SelectTrigger>
                  <SelectContent sheetTitle="SLICE COUNT">
                    {[2, 4, 8, 16].map((count) => (
                      <SelectItem key={count} value={String(count)}>
                        {count} SLICES
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Tooltip>

              <Tooltip title="Time & Pitch Engine" description="Choose how pitched notes stretch or slice audio">
                <Select
                  value={engineMode}
                  onValueChange={(v) => updateEngineMode(normalizeEngineMode(v))}
                >
                  <SelectTrigger
                    className="toolbox-text-input toolbox-select-compact select-field-trigger"
                    aria-label="Time and pitch engine"
                    disabled={isChecking}
                  >
                    <span>
                      {(ENGINE_MODE_OPTIONS.find((m) => m.mode === engineMode)?.label ?? 'Repitch').toUpperCase()}
                    </span>
                    <ChevronDown size={11} aria-hidden="true" />
                  </SelectTrigger>
                  <SelectContent sheetTitle="TIME & PITCH ENGINE">
                    {ENGINE_MODE_OPTIONS.map((opt) => (
                      <SelectItem key={opt.mode} value={opt.mode}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Tooltip>

              <Tooltip title="Import .sfz Zone Map" description="Load key ranges, velocity layers, and loop regions from an SFZ file">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={isChecking}
                  onClick={() => sfzInputRef.current?.click()}
                >
                  <FileText size={12} />
                  <span className="daw-btn-label">.SFZ</span>
                </Button>
              </Tooltip>

              <Tooltip title="Select a Different Audio File">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={isChecking}
                  onClick={() => handleResetSample(false)}
                >
                  <RefreshCw size={12} />
                  <span className="daw-btn-label">REPLACE</span>
                </Button>
              </Tooltip>
            </>
          )}

          <Tooltip
            title={isRecording ? 'Stop Capture' : 'Capture Lossless Audio'}
            description="Record directly from your microphone into the sampler with no external check"
          >
            <Button
              size="sm"
              variant={isRecording ? 'danger' : 'ghost'}
              data-guide="sample.record"
              disabled={isChecking}
              onClick={() => void handleToggleVoiceRecord()}
            >
              {isRecording ? <Square size={12} /> : <Mic size={12} color={theme.error} />}
              <span className="daw-btn-label">{isRecording ? 'STOP' : 'RECORD'}</span>
            </Button>
          </Tooltip>

          {audioBuffer && !isGated && onCaptureVoice && (
            <Tooltip
              title="Save Voice"
              description="Save this vocal to your library"
            >
              <Button
                size="sm"
                variant="secondary"
                disabled={isChecking}
                onClick={handleCaptureAsVoice}
              >
                <Mic2 size={12} />
                <span className="daw-btn-label">AS VOICE</span>
              </Button>
            </Tooltip>
          )}

          {audioBuffer && !isGated && (
            <Tooltip title="Import Sample into Timeline">
              <Button
                size="sm"
                variant="primary"
                data-guide="sample.import"
                onClick={() => void handleImportToDaw()}
                disabled={isChecking}
              >
                {isChecking ? (
                  <>
                    <Loader2 size={12} className="song-spin" aria-hidden="true" />
                    <span>CHECKING...</span>
                  </>
                ) : (
                  <>
                    <Plus size={12} />
                    <span>IMPORT</span>
                  </>
                )}
              </Button>
            </Tooltip>
          )}

          {inline && !inModal && (
            <Tooltip title="Expand Sampler" description="Open full-screen multi-zone slicer and ADSR controls">
              <button
                type="button"
                className="wb-btn-xs"
                aria-label="Expand Sampler"
                onClick={() => setIsModalOpen(true)}
              >
                <Maximize2 size={11} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {!audioBuffer ? (
        <div
          onDrop={handleDrop}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onClick={() => fileInputRef.current?.click()}
          data-guide="sample.source"
          role="button"
          tabIndex={0}
          aria-label="Upload sample"
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          className={`sample-dropzone ${isDragging ? 'active' : ''}`}
        >
          <Upload
            size={22}
            color={isDragging ? theme.accent : theme.textTertiary}
            className="sample-dropzone-icon"
          />
          <p className="sample-dropzone-title">
            Drop audio loop/sample, click to browse, or record microphone
          </p>
          <p className="sample-dropzone-sub">
            WAV, MP3, FLAC, OGG · Transient auto-slice, draggable markers, key zones &amp; ADSR
          </p>
        </div>
      ) : (
        <div className="sample-active-container">
          <div
            ref={waveBoxRef}
            className={`sample-waveform-box ${draggingBoundary !== null ? 'is-dragging-marker' : ''}`}
            onPointerDown={handleWavePointerDown}
            onPointerMove={handleWavePointerMove}
            onPointerUp={handleWavePointerUp}
            onPointerCancel={handleWavePointerUp}
          >
            <canvas
              ref={inModal ? modalCanvasRef : canvasRef}
              className="sample-waveform-inner"
              aria-label="Sample waveform with draggable slice markers"
            />
          </div>

          {gate.status === 'caution' ? (
            <CautionGate
              scanId={gate.scanId}
              scan={gate.scan}
              onCleared={(url) => completeDawImport(url, 'Imported (mix-only)')}
              onReplace={() => handleResetSample(true)}
            />
          ) : gate.status === 'blocked' ? (
            <div
              className="alert-error sample-gate-panel"
              role="alert"
            >
              <div className="sample-gate-head">
                <span className="sample-gate-title">
                  <ShieldAlert size={14} aria-hidden="true" />
                  <span>COPYRIGHTED AUDIO — CANNOT IMPORT</span>
                </span>
                {blockedMatchSummary && (
                  <Tooltip title="Matched Recording" description={blockedMatchSummary}>
                    <span className="sample-gate-match">
                      {blockedMatchSummary}
                    </span>
                  </Tooltip>
                )}
              </div>
              <div className="sample-gate-actions">
                <Tooltip title="View Match Details" description="Inspect detected audio match report">
                  <Button size="xs" variant="ghost" onClick={() => setReportOpen(true)}>
                    DETAILS
                  </Button>
                </Tooltip>
                <Tooltip title="Replace Sample" description="Choose a different audio file instead">
                  <Button size="xs" variant="secondary" onClick={() => handleResetSample(true)}>
                    REPLACE
                  </Button>
                </Tooltip>
              </div>
            </div>
          ) : (
            <>
              <div className="sample-slices-grid">
                {slicePageCount > 1 && (
                  <Tooltip title="Previous Slices">
                    <button
                      type="button"
                      className="sample-slice-btn"
                      disabled={safeSlicePage <= 0}
                      onClick={() => setSlicePage((p) => Math.max(0, p - 1))}
                      aria-label="Previous slices"
                    >
                      <ChevronLeft size={12} />
                    </button>
                  </Tooltip>
                )}
                {visibleSlices.map((idx) => {
                  const zone = effectiveZones[idx];
                  const zLoVel = velNormToMidi(zone?.lowVel, 0);
                  const zHiVel = velNormToMidi(zone?.highVel, 127);
                  const isVelSplit = zLoVel > 0 || zHiVel < 127;
                  const zoneMode = resolveZonePlayMode(zone);
                  return (
                    <Tooltip
                      key={zone?.id ?? idx}
                      title={`Slice ${idx + 1}`}
                      description={`Key ${midiToLabel(zone?.lowKey ?? 48 + idx)}–${midiToLabel(zone?.highKey ?? 48 + idx)} · Vel ${zLoVel}–${zHiVel} · ${PLAY_MODE_OPTIONS.find((o) => o.mode === zoneMode)?.label ?? 'One-Shot'}`}
                    >
                      <button
                        type="button"
                        onPointerDown={() => {
                          if (zoneMode === 'gate') {
                            gateHeldRef.current = true;
                            handlePreviewSample(idx);
                          }
                        }}
                        onPointerUp={() => {
                          if (zoneMode === 'gate') {
                            handleReleaseGatePreview(idx);
                          }
                        }}
                        onPointerLeave={() => {
                          if (zoneMode === 'gate' && gateHeldRef.current) {
                            handleReleaseGatePreview(idx);
                          }
                        }}
                        onPointerCancel={() => {
                          if (zoneMode === 'gate') {
                            handleReleaseGatePreview(idx);
                          }
                        }}
                        onClick={() => {
                          if (gateHeldRef.current) {
                            gateHeldRef.current = false;
                            return;
                          }
                          handlePreviewSample(idx);
                        }}
                        className={`sample-slice-btn ${activeSlice === idx ? 'active' : ''}`}
                      >
                        Slice {idx + 1}
                        {isVelSplit ? ` · V${zLoVel}` : ''}
                      </button>
                    </Tooltip>
                  );
                })}
                {slicePageCount > 1 && (
                  <Tooltip title="Next Slices">
                    <button
                      type="button"
                      className="sample-slice-btn"
                      disabled={safeSlicePage >= slicePageCount - 1}
                      onClick={() => setSlicePage((p) => Math.min(slicePageCount - 1, p + 1))}
                      aria-label="Next slices"
                    >
                      <ChevronRight size={12} />
                    </button>
                  </Tooltip>
                )}
              </div>

              {/* Per-Zone Playback Mode, Key Range & Root Controls */}
              {selectedZone && (!isMobile || inModal) && (
                <>
                  <div className="wb-zone-bar">
                    <span className="wb-zone-pill">
                      Z{selectedZoneIdx + 1}
                    </span>

                    <div className="wb-zone-loop-group" role="group" aria-label="Zone playback mode">
                      <span className="wb-zone-loop-lbl">MODE</span>
                      {PLAY_MODE_OPTIONS.map((opt) => {
                        const activeMode = resolveZonePlayMode(selectedZone) === opt.mode;
                        return (
                          <Tooltip key={opt.mode} title={opt.label} description={opt.desc}>
                            <button
                              type="button"
                              className={`wb-preset-pill ${activeMode ? 'active' : ''}`}
                              aria-pressed={activeMode}
                              onClick={() =>
                                updateSelectedZone({
                                  playMode: opt.mode,
                                  loopMode: playModeToLoopMode(opt.mode),
                                })
                              }
                            >
                              {opt.label}
                            </button>
                          </Tooltip>
                        );
                      })}
                    </div>

                    <label className="wb-zone-ctrl">
                      <span>LOW</span>
                      <select
                        className="wb-mini-select"
                        aria-label="Zone low key"
                        value={selectedZone.lowKey}
                        onChange={(e) => updateSelectedZone({ lowKey: Number(e.target.value) })}
                      >
                        {MIDI_NOTE_OPTIONS.map((m) => (
                          <option key={m} value={m}>
                            {midiToLabel(m)}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="wb-zone-ctrl">
                      <span>HIGH</span>
                      <select
                        className="wb-mini-select"
                        aria-label="Zone high key"
                        value={selectedZone.highKey}
                        onChange={(e) => updateSelectedZone({ highKey: Number(e.target.value) })}
                      >
                        {MIDI_NOTE_OPTIONS.map((m) => (
                          <option key={m} value={m}>
                            {midiToLabel(m)}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="wb-zone-ctrl">
                      <span>ROOT</span>
                      <select
                        className="wb-mini-select"
                        aria-label="Zone root note"
                        value={selectedZone.rootNote}
                        onChange={(e) => updateSelectedZone({ rootNote: Number(e.target.value) })}
                      >
                        {MIDI_NOTE_OPTIONS.map((m) => (
                          <option key={m} value={m}>
                            {midiToLabel(m)}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="wb-zone-ctrl">
                      <span>RR GRP</span>
                      <select
                        className="wb-mini-select"
                        aria-label="Zone round-robin group"
                        value={Math.max(0, Math.min(8, Math.round(selectedZone.rrGroup ?? 0)))}
                        onChange={(e) =>
                          updateSelectedZone({
                            rrGroup: Math.max(0, Math.min(8, Number(e.target.value) || 0)),
                          })
                        }
                      >
                        <option value={0}>OFF</option>
                        {[1, 2, 3, 4, 5, 6, 7, 8].map((g) => (
                          <option key={g} value={g}>
                            G{g}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="wb-zone-ctrl">
                      <span>RR STEP</span>
                      <select
                        className="wb-mini-select"
                        aria-label="Zone round-robin step"
                        disabled={(selectedZone.rrGroup ?? 0) === 0}
                        value={Math.max(0, Math.min(7, Math.round(selectedZone.rrIndex ?? 0)))}
                        onChange={(e) =>
                          updateSelectedZone({
                            rrIndex: Math.max(0, Math.min(7, Number(e.target.value) || 0)),
                          })
                        }
                      >
                        {[0, 1, 2, 3, 4, 5, 6, 7].map((step) => (
                          <option key={step} value={step}>
                            #{step + 1}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {/* Velocity Multi-Layer Zones & Gain Row */}
                  <div className="wb-zone-bar wb-zone-vel-row">
                    <label className="wb-zone-ctrl">
                      <span>VEL MIN {velNormToMidi(selectedZone.lowVel, 0)}</span>
                      <input
                        type="range"
                        className="wb-zone-slider"
                        aria-label="Zone velocity min"
                        min={0}
                        max={127}
                        step={1}
                        value={velNormToMidi(selectedZone.lowVel, 0)}
                        onChange={(e) =>
                          updateSelectedZone({ lowVel: velMidiToNorm(Number(e.target.value)) })
                        }
                      />
                    </label>

                    <label className="wb-zone-ctrl">
                      <span>VEL MAX {velNormToMidi(selectedZone.highVel, 127)}</span>
                      <input
                        type="range"
                        className="wb-zone-slider"
                        aria-label="Zone velocity max"
                        min={0}
                        max={127}
                        step={1}
                        value={velNormToMidi(selectedZone.highVel, 127)}
                        onChange={(e) =>
                          updateSelectedZone({ highVel: velMidiToNorm(Number(e.target.value)) })
                        }
                      />
                    </label>

                    <label className="wb-zone-ctrl">
                      <span>GAIN {formatGainDb(selectedZone.gainDb)}</span>
                      <input
                        type="range"
                        className="wb-zone-slider"
                        aria-label="Zone gain"
                        min={-24}
                        max={12}
                        step={0.5}
                        value={Number.isFinite(selectedZone.gainDb) ? selectedZone.gainDb : 0}
                        onChange={(e) => updateSelectedZone({ gainDb: Number(e.target.value) })}
                      />
                    </label>

                    <div className="wb-zone-loop-group" role="group" aria-label="Velocity layers">
                      <Tooltip
                        title="Add Velocity Layer"
                        description="Split this zone into overlapping velocity layers on the same key range"
                      >
                        <button
                          type="button"
                          className="wb-preset-pill"
                          disabled={effectiveZones.length >= 16}
                          onClick={handleAddVelocityLayer}
                        >
                          + LAYER
                        </button>
                      </Tooltip>
                      {effectiveZones.length > 1 && (
                        <Tooltip title="Delete Zone" description="Remove the selected zone layer">
                          <button
                            type="button"
                            className="wb-preset-pill"
                            aria-label="Delete zone"
                            onClick={() => handleRemoveZone(selectedZoneIdx)}
                          >
                            <Trash2 size={10} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  </div>
                </>
              )}

              {/* Granular Engine Controls (params 8..12) */}
              {engineMode === 'granular' && (!isMobile || inModal) && (
                <div className="wb-sampler-adsr" aria-label="Granular engine controls">
                  <Tooltip title="Grain Size" description="Duration of each overlapping grain window (10–250 ms)">
                    <label className="wb-adsr-cell">
                      <span>GRAIN {Math.round(grainMs)}ms</span>
                      <input
                        type="range"
                        aria-label="Grain size"
                        min={10}
                        max={250}
                        step={2}
                        value={grainMs}
                        onChange={(e) => updateGranularParam('grainMs', parseFloat(e.target.value))}
                      />
                    </label>
                  </Tooltip>
                  <Tooltip title="Grain Density" description="Number of simultaneous grains triggered per second">
                    <label className="wb-adsr-cell">
                      <span>DENS {density.toFixed(1)}/s</span>
                      <input
                        type="range"
                        aria-label="Grain density"
                        min={1}
                        max={32}
                        step={0.5}
                        value={density}
                        onChange={(e) => updateGranularParam('density', parseFloat(e.target.value))}
                      />
                    </label>
                  </Tooltip>
                  <Tooltip title="Position Jitter" description="Randomize grain playback head position">
                    <label className="wb-adsr-cell">
                      <span>JITTER {Math.round(jitter * 100)}%</span>
                      <input
                        type="range"
                        aria-label="Grain jitter"
                        min={0}
                        max={1}
                        step={0.02}
                        value={jitter}
                        onChange={(e) => updateGranularParam('jitter', parseFloat(e.target.value))}
                      />
                    </label>
                  </Tooltip>
                  <Tooltip title="Grain Detune" description="Micro-pitch scatter across active grains (0–50 cents)">
                    <label className="wb-adsr-cell">
                      <span>DETUNE {Math.round(detune)}ct</span>
                      <input
                        type="range"
                        aria-label="Grain detune"
                        min={0}
                        max={50}
                        step={1}
                        value={detune}
                        onChange={(e) => updateGranularParam('detune', parseFloat(e.target.value))}
                      />
                    </label>
                  </Tooltip>
                  <Tooltip title="Stereo Spread" description="Pan width distribution of spawned grains">
                    <label className="wb-adsr-cell">
                      <span>SPREAD {Math.round(spread * 100)}%</span>
                      <input
                        type="range"
                        aria-label="Grain spread"
                        min={0}
                        max={1}
                        step={0.02}
                        value={spread}
                        onChange={(e) => updateGranularParam('spread', parseFloat(e.target.value))}
                      />
                    </label>
                  </Tooltip>
                </div>
              )}

              {/* ADSR Envelope Row */}
              {(!isMobile || inModal) && (
                <div className="wb-sampler-adsr">
                  <Tooltip title="Attack" description="Fade-in time at the start of each triggered zone">
                    <label className="wb-adsr-cell">
                      <span>ATK {Math.round(attack * 1000)}ms</span>
                      <input
                        type="range"
                        min={0.001}
                        max={0.5}
                        step={0.005}
                        value={attack}
                        onChange={(e) => updateAdsr('attack', parseFloat(e.target.value))}
                      />
                    </label>
                  </Tooltip>
                  <Tooltip title="Decay" description="Time to settle from peak level down to sustain">
                    <label className="wb-adsr-cell">
                      <span>DEC {Math.round(decay * 1000)}ms</span>
                      <input
                        type="range"
                        min={0.01}
                        max={1.5}
                        step={0.02}
                        value={decay}
                        onChange={(e) => updateAdsr('decay', parseFloat(e.target.value))}
                      />
                    </label>
                  </Tooltip>
                  <Tooltip title="Sustain" description="Held amplitude level while a zone plays">
                    <label className="wb-adsr-cell">
                      <span>SUS {Math.round(sustain * 100)}%</span>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.02}
                        value={sustain}
                        onChange={(e) => updateAdsr('sustain', parseFloat(e.target.value))}
                      />
                    </label>
                  </Tooltip>
                  <Tooltip title="Release" description="Fade-out tail after a zone ends">
                    <label className="wb-adsr-cell">
                      <span>REL {Math.round(release * 1000)}ms</span>
                      <input
                        type="range"
                        min={0.01}
                        max={2.0}
                        step={0.02}
                        value={release}
                        onChange={(e) => updateAdsr('release', parseFloat(e.target.value))}
                      />
                    </label>
                  </Tooltip>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </>
  );

  return (
    <div className="sample-importer-wrap wb-inst-item">
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*"
        className="sample-file-input"
        onChange={(e) => {
          if (e.target.files && e.target.files[0]) {
            void handleFileProcess(e.target.files[0], undefined, 'upload');
          }
          e.target.value = '';
        }}
      />
      <input
        ref={sfzInputRef}
        type="file"
        accept=".sfz,text/plain"
        className="sample-file-input"
        aria-label="Import SFZ zone map"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void handleSfzImport(f);
        }}
      />
      {!audioBuffer ? (
        <EmptyInstrumentCard
          classPrefix="sampler"
          icon={<Scissors size={16} />}
          title="Sampler"
          description="Drop audio, record voice, or chop stems into live ADSR slices."
          fullLabel="OPEN SAMPLER"
          shortLabel="OPEN"
          guideId={isModalOpen ? '' : 'sample.source'}
          onCreate={() => setIsModalOpen(true)}
        />
      ) : (
        <ActiveInstrumentRow
          classPrefix="sampler"
          icon={<Scissors size={16} />}
          title={boundSamplerTrack?.name || 'Sampler'}
          summary={formatSamplerSummary(fileName, audioBuffer.duration, effectiveSliceCount, gate)}
          ctaFull="OPEN SAMPLER"
          ctaShort="OPEN"
          previewAction={
            <div className="wb-pill-strip">
              <Tooltip title="Add Another Sampler Track" description="Create an independent sampler instance">
                <button
                  type="button"
                  className="wb-btn-xs"
                  aria-label="New Sampler track"
                  onClick={handleAddNewSamplerTrack}
                >
                  <Plus size={10} />
                </button>
              </Tooltip>
              <LayerPreviewButton
                isPlaying={isPreviewActive}
                onToggle={() => handlePreviewSample()}
                compact
                tooltip="Preview sample"
              />
            </div>
          }
          onOpen={() => setIsModalOpen(true)}
        />
      )}

      {isModalOpen && (
        <Modal
          isOpen={isModalOpen}
          onClose={() => setIsModalOpen(false)}
          title={`MULTI-ZONE SAMPLER${fileName ? ` • ${fileName.toUpperCase()}` : boundSamplerTrack?.name ? ` • ${boundSamplerTrack.name.toUpperCase()}` : ''}`}
          headerMeta={
            <div className="wb-pill-strip">
              <InstrumentInstanceSwitcher
                activeTrackId={boundSamplerTrack?.id}
                filterKinds={['sampler']}
                compact={isMobile}
              />
              <InstrumentPlayButton
                isPlaying={isPreviewActive}
                onToggle={() => handlePreviewSample()}
                shortcut="Space"
              />
            </div>
          }
          size="lg"
        >
          <div className="daw-instrument-modal-body">
            <InstrumentModalTabs active="sampler" />
            {renderSamplerContent(true)}
          </div>
        </Modal>
      )}

      {reportOpen && gate.status === 'blocked' && (
        <Suspense fallback={null}>
          <SampleReport
            isOpen
            onClose={() => setReportOpen(false)}
            sampleReport={{
              title: fileName || 'Sample',
              audioUrl: fileUrl,
              duration: audioBuffer?.duration ?? gate.scan.duration_sec ?? 0,
              check: scanToCheck(gate.scan, songId, fileUrl),
            }}
          />
        </Suspense>
      )}
    </div>
  );
};
