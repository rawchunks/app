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
import type { DAWClip, DAWTrack, SamplerLoopMode, SamplerZone } from '@/lib/daw/types';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost, type SamplerZoneConfig } from '@/lib/daw/host';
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
  const rrGroup = Math.max(0, Math.min(8, Math.round(Number(zone.rrGroup) || 0)));
  const rrIndex = Math.max(0, Math.min(7, Math.round(Number(zone.rrIndex) || 0)));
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
  return regions.slice(0, 64).map((ops, idx) => {
    const keyVal = ops.key !== undefined ? parseSfzNoteToken(ops.key, 60) : null;
    const lowKey = keyVal ?? parseSfzNoteToken(ops.lokey, 0);
    const highKey = keyVal ?? parseSfzNoteToken(ops.hikey, 127);
    const rootNote = parseSfzNoteToken(ops.pitch_keycenter, keyVal ?? Math.round((lowKey + highKey) / 2));
    const lowVel = velMidiToNorm(Number.isFinite(Number(ops.lovel)) ? Number(ops.lovel) : 0);
    const highVel = velMidiToNorm(Number.isFinite(Number(ops.hivel)) ? Number(ops.hivel) : 127);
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
    const rrGroup = Number.isFinite(Number(ops.seq_length))
      ? Math.max(0, Math.min(8, Math.round(Number(ops.seq_length))))
      : 0;
    const rrIndex = Number.isFinite(Number(ops.seq_position))
      ? Math.max(0, Math.min(7, Math.round(Number(ops.seq_position)) - 1))
      : 0;
    return {
      id: `sfz-zone-${idx + 1}`,
      name: ops.sample || `SFZ Zone ${idx + 1}`,
      url: fallbackUrl ?? ops.sample ?? '',
      rootNote,
      lowKey: Math.min(lowKey, highKey),
      highKey: Math.max(lowKey, highKey),
      lowVel: Math.min(lowVel, highVel),
      highVel: Math.max(lowVel, highVel),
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

export const Sampler: React.FC<SamplerProps> = ({ onImportComplete, active = true, inline = false }) => {
  const songId = useDawStore((s) => s.songId);
  const tracks = useDawStore((s) => s.tracks);
  const addTrack = useDawStore((s) => s.addTrack);
  const addClip = useDawStore((s) => s.addClip);
  const addTrackDevice = useDawStore((s) => s.addTrackDevice);
  const updateTrackDevice = useDawStore((s) => s.updateTrackDevice);
  const isPlaying = useDawStore((s) => s.isPlaying);

  const theme = useMemo(() => readTheme(), []);
  const isMobile = useMobile();

  const [isDragging, setIsDragging] = useState(false);
  const [audioBuffer, setAudioBuffer] = useState<AudioBuffer | null>(null);
  const [fileName, setFileName] = useState<string>('');
  const [fileUrl, setFileUrl] = useState<string>('');
  const [peaks, setPeaks] = useState<number[]>([]);
  const [numSlices, setNumSlices] = useState<number>(8);
  const [slicePage, setSlicePage] = useState<number>(0);
  const [activeSlice, setActiveSlice] = useState<number | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [importing, setImporting] = useState(false);
  const [choppingTrackId, setChoppingTrackId] = useState<string | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);

  // ADSR envelope state
  const [attack, setAttack] = useState<number>(0.005);
  const [decay, setDecay] = useState<number>(0.18);
  const [sustain, setSustain] = useState<number>(0.8);
  const [release, setRelease] = useState<number>(0.25);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const waveBoxRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const modalCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const ownsObjectUrlRef = useRef<boolean>(false);

  const waveSize = useSize(waveBoxRef);

  const choppableTracks = useMemo(
    () => tracks.filter((t) => t.clips.some((c) => Boolean(c.url))).slice(0, 6),
    [tracks],
  );

  const slicesPerPage = isMobile ? 4 : 8;
  const slicePageCount = Math.max(1, Math.ceil(numSlices / slicesPerPage));
  const safeSlicePage = Math.max(0, Math.min(slicePage, slicePageCount - 1));
  const visibleSlices = useMemo(() => {
    const start = safeSlicePage * slicesPerPage;
    const end = Math.min(numSlices, start + slicesPerPage);
    return Array.from({ length: Math.max(0, end - start) }, (_, i) => start + i);
  }, [safeSlicePage, slicesPerPage, numSlices]);

  useEffect(
    () => () => {
      if (fileUrl && ownsObjectUrlRef.current) URL.revokeObjectURL(fileUrl);
    },
    [fileUrl],
  );

  useEffect(() => {
    if (!audioBuffer) return;
    const targets = [canvasRef.current, isModalOpen ? modalCanvasRef.current : null].filter(
      (c): c is HTMLCanvasElement => Boolean(c),
    );
    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;

    for (const canvas of targets) {
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;

      const width = Math.max(160, canvas.clientWidth || waveSize.width || 320);
      const height = Math.max(32, canvas.clientHeight || waveSize.height || 56);

      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      if (activeSlice !== null && numSlices > 1) {
        const sliceW = width / numSlices;
        ctx.save();
        ctx.globalAlpha = 0.16;
        ctx.fillStyle = theme.accent;
        ctx.fillRect(activeSlice * sliceW, 0, sliceW, height);
        ctx.restore();
      }

      if (peaks.length > 0) {
        const barSpan = width / peaks.length;
        const barW = Math.max(1, barSpan - 1);
        const midY = height / 2;
        const maxH = height * 0.84;

        for (let i = 0; i < peaks.length; i++) {
          const amp = Math.max(0.08, Math.min(1, peaks[i] ?? 0));
          const h = amp * maxH;
          const x = i * barSpan;
          const sliceOfBar = Math.floor((i / peaks.length) * numSlices);
          const inActiveSlice = activeSlice !== null && sliceOfBar === activeSlice;
          ctx.fillStyle = inActiveSlice ? theme.accent : theme.primary;
          ctx.globalAlpha = inActiveSlice ? 0.96 : 0.72;
          ctx.fillRect(x, midY - h / 2, barW, h);
        }
        ctx.globalAlpha = 1;
      }

      if (numSlices > 1) {
        ctx.strokeStyle = theme.warning;
        ctx.globalAlpha = 0.65;
        ctx.lineWidth = 1;
        for (let i = 1; i < numSlices; i++) {
          const x = Math.round((i / numSlices) * width) + 0.5;
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, height);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
    }
  }, [audioBuffer, peaks, numSlices, activeSlice, waveSize.width, waveSize.height, theme, isModalOpen]);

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

  const handleFileProcess = async (file: File | Blob, customName?: string) => {
    dawEngine.stopAuditionTake();
    setPreviewing(false);
    setActiveSlice(null);
    setAudioBuffer(null);
    setPeaks([]);
    const name = customName || (file instanceof File ? file.name : `sample-${Date.now()}.wav`);
    setFileName(name);
    const objectUrl = URL.createObjectURL(file);
    ownsObjectUrlRef.current = true;
    setFileUrl(objectUrl);

    try {
      const decoded = await decodeAudioFile(file);
      const generatedPeaks = extractPeaksFromBuffer(decoded, 128);
      setAudioBuffer(decoded);
      setPeaks(generatedPeaks);
      setIsModalOpen(true);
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
      dawEngine.stopAuditionTake();
      setPreviewing(false);
      setActiveSlice(null);

      let decoded = dawEngine.getClipAudioBuffer(srcTrack.id, clip.id);
      if (!decoded) {
        const res = await fetch(clip.url);
        if (!res.ok) throw new Error(`Could not load ${srcTrack.name} audio`);
        const blob = await res.blob();
        decoded = await decodeAudioFile(blob);
      }

      ownsObjectUrlRef.current = false;
      setFileUrl(clip.url);
      setFileName(`${srcTrack.name} stem`);
      setAudioBuffer(decoded);
      setPeaks(extractPeaksFromBuffer(decoded, 128));
      toast.success(`Loaded ${srcTrack.name} into slicer (${numSlices} slices)`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Could not chop ${srcTrack.name}`);
    } finally {
      setChoppingTrackId(null);
    }
  };

  const handleToggleVoiceRecord = async () => {
    if (isRecording) {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      setIsRecording(false);
    } else {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        audioChunksRef.current = [];
        const mediaRecorder = new MediaRecorder(stream);
        mediaRecorderRef.current = mediaRecorder;

        mediaRecorder.ondataavailable = (e) => {
          if (e.data.size > 0) audioChunksRef.current.push(e.data);
        };

        mediaRecorder.onstop = () => {
          const audioBlob = new Blob(audioChunksRef.current, { type: mediaRecorder.mimeType });
          stream.getTracks().forEach((t) => t.stop());
          void handleFileProcess(audioBlob, `Voice Sample ${new Date().toLocaleTimeString()}`);
          toast.success('Voice sample captured!');
        };

        mediaRecorder.start();
        setIsRecording(true);
        toast.info('Recording voice sample... Click stop when finished.');
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : 'Microphone access denied or unavailable');
      }
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      void handleFileProcess(e.dataTransfer.files[0]);
    }
  };

  useEffect(() => {
    if (!isPlaying && previewing) {
      setPreviewing(false);
    }
  }, [isPlaying, previewing]);

  const handlePreviewSample = (sliceIdx?: number) => {
    if (!fileUrl || !audioBuffer) {
      if (isPlaying) {
        dawEngine.pauseTransport();
        return;
      }
      void dawEngine.init().catch(() => {});
      void dawEngine.startTransport(false);
      return;
    }
    if (sliceIdx === undefined && previewing) {
      dawEngine.stopAuditionTake();
      setPreviewing(false);
      return;
    }
    void dawEngine.init().catch(() => {});
    setActiveSlice(sliceIdx ?? null);
    const start = sliceIdx === undefined ? 0 : (sliceIdx * audioBuffer.duration) / numSlices;
    const end =
      sliceIdx === undefined ? audioBuffer.duration : start + audioBuffer.duration / numSlices;
    dawEngine.auditionTake(fileUrl, start, end, 0);
    setPreviewing(true);
  };

  const handleImportToDaw = async () => {
    if (!audioBuffer || !fileUrl || importing) return;
    setImporting(true);
    try {
      const channels = Array.from({ length: audioBuffer.numberOfChannels }, (_, index) =>
        audioBuffer.getChannelData(index),
      );
      const wav = dawEngine.encodeWavBlob(channels, audioBuffer.sampleRate, audioBuffer.length);
      const response = await uploadWav(songId, wav, 'sample.wav');
      const result = (await response.json()) as { url?: string; error?: string };
      if (!response.ok || !result.url) throw new Error(result.error || 'Could not save sample');

      const sliced = numSlices > 1 && activeSlice !== null;
      const offset = sliced ? (activeSlice * audioBuffer.duration) / numSlices : 0;
      const duration = sliced ? audioBuffer.duration / numSlices : audioBuffer.duration;
      const trackName = `SAMPLE: ${stripExtension(fileName)}`;
      const newTrack = addTrack('sample', trackName);
      const clip: DAWClip = {
        id: `clip-${crypto.randomUUID()}`,
        name: sliced ? `${fileName} (Slice ${activeSlice + 1})` : fileName,
        url: result.url,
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
        params: { attack, decay, sustain, release },
      });
      await dawEngine.loadClip(newTrack.id, clip.id, result.url, 0, offset, duration);
      dawEngine.stopAuditionTake();
      setPreviewing(false);
      toast.success(`Imported sample into track "${trackName}"`);
      onImportComplete?.(newTrack.id);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not import sample');
    } finally {
      setImporting(false);
    }
  };

  const isPreviewActive = audioBuffer ? previewing : isPlaying;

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
              {choppableTracks.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className="wb-preset-pill"
                  style={{ '--ch-color': t.id === 'master' ? '#4ef5b8' : getStemColor(t.name) } as React.CSSProperties}
                  disabled={choppingTrackId !== null}
                  onClick={() => void handleChopTrack(t)}
                >
                  {choppingTrackId === t.id ? '...' : formatTrackBadgeCode(t)}
                </button>
              ))}
            </div>
          ) : (
            <span className="wb-muted-tag">SAMPLER &amp; SLICER</span>
          )}
        </div>

        <div className="sample-header-actions">
          {audioBuffer && (
            <>
              <Select
                value={String(numSlices)}
                onValueChange={(v) => {
                  setNumSlices(parseInt(v, 10));
                  setActiveSlice(null);
                  setSlicePage(0);
                }}
              >
                <SelectTrigger
                  className="toolbox-text-input toolbox-select-compact select-field-trigger"
                  aria-label="Slice count"
                  data-guide="sample.slices"
                >
                  <span>{numSlices} SLICES</span>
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

              <Tooltip title="Select a Different Audio File">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    dawEngine.stopAuditionTake();
                    setPreviewing(false);
                    setActiveSlice(null);
                    setAudioBuffer(null);
                    setPeaks([]);
                    setFileUrl('');
                  }}
                >
                  <RefreshCw size={12} />
                  <span className="daw-btn-label">REPLACE</span>
                </Button>
              </Tooltip>
            </>
          )}

          <Tooltip title={isRecording ? 'Stop Voice Recording' : 'Record Microphone Voice Sample'}>
            <Button
              size="sm"
              variant={isRecording ? 'danger' : 'ghost'}
              data-guide="sample.record"
              onClick={() => void handleToggleVoiceRecord()}
            >
              {isRecording ? <Square size={12} /> : <Mic size={12} color={theme.error} />}
              <span className="daw-btn-label">{isRecording ? 'STOP' : 'RECORD'}</span>
            </Button>
          </Tooltip>

          {audioBuffer && (
            <Tooltip title="Import Sample into DAW Workstation">
              <Button
                size="sm"
                variant="primary"
                data-guide="sample.import"
                onClick={() => void handleImportToDaw()}
                disabled={importing}
              >
                <Plus size={12} />
                <span className="daw-btn-label">IMPORT</span>
              </Button>
            </Tooltip>
          )}

          {inline && !inModal && (
            <button
              type="button"
              className="wb-btn-xs"
              aria-label="Expand Sampler"
              onClick={() => setIsModalOpen(true)}
            >
              <Maximize2 size={11} />
            </button>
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
          data-guide={!inModal ? 'sample.source' : undefined}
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
            Drop audio loop/sample, click to browse, or choose CHOP above
          </p>
          <p className="sample-dropzone-sub">
            WAV, MP3, FLAC, OGG · Live slice pads &amp; ADSR shaping
          </p>
        </div>
      ) : (
        <div className="sample-active-container">
          <div
            ref={!inModal ? waveBoxRef : undefined}
            className="sample-waveform-box"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const frac = Math.max(0, Math.min(0.999, (e.clientX - rect.left) / Math.max(1, rect.width)));
              handlePreviewSample(Math.floor(frac * numSlices));
            }}
          >
            <canvas
              ref={inModal ? modalCanvasRef : canvasRef}
              className="sample-waveform-inner"
              aria-label="Sample waveform"
            />
          </div>

          <div className="sample-slices-grid">
            {slicePageCount > 1 && (
              <button
                type="button"
                className="sample-slice-btn"
                disabled={safeSlicePage <= 0}
                onClick={() => setSlicePage((p) => Math.max(0, p - 1))}
                aria-label="Previous slices"
              >
                <ChevronLeft size={12} />
              </button>
            )}
            {visibleSlices.map((idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => handlePreviewSample(idx)}
                className={`sample-slice-btn ${activeSlice === idx ? 'active' : ''}`}
              >
                Slice {idx + 1}
              </button>
            ))}
            {slicePageCount > 1 && (
              <button
                type="button"
                className="sample-slice-btn"
                disabled={safeSlicePage >= slicePageCount - 1}
                onClick={() => setSlicePage((p) => Math.min(slicePageCount - 1, p + 1))}
                aria-label="Next slices"
              >
                <ChevronRight size={12} />
              </button>
            )}
          </div>

          {/* ADSR Envelope Row */}
          {(!isMobile || inModal) && (
            <div className="wb-sampler-adsr">
              <label className="wb-adsr-cell">
                <span>ATK {Math.round(attack * 1000)}ms</span>
                <input type="range" min={0.001} max={0.5} step={0.005} value={attack} onChange={(e) => setAttack(parseFloat(e.target.value))} />
              </label>
              <label className="wb-adsr-cell">
                <span>DEC {Math.round(decay * 1000)}ms</span>
                <input type="range" min={0.01} max={1.5} step={0.02} value={decay} onChange={(e) => setDecay(parseFloat(e.target.value))} />
              </label>
              <label className="wb-adsr-cell">
                <span>SUS {Math.round(sustain * 100)}%</span>
                <input type="range" min={0} max={1} step={0.02} value={sustain} onChange={(e) => setSustain(parseFloat(e.target.value))} />
              </label>
              <label className="wb-adsr-cell">
                <span>REL {Math.round(release * 1000)}ms</span>
                <input type="range" min={0.01} max={2.0} step={0.02} value={release} onChange={(e) => setRelease(parseFloat(e.target.value))} />
              </label>
            </div>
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
            void handleFileProcess(e.target.files[0]);
          }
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
          guideId="sample.source"
          onCreate={() => setIsModalOpen(true)}
        />
      ) : (
        <ActiveInstrumentRow
          classPrefix="sampler"
          icon={<Scissors size={16} />}
          title="Sampler"
          summary={`${fileName} · ${audioBuffer.duration.toFixed(1)}s · ${numSlices} slices`}
          ctaFull="OPEN SAMPLER"
          ctaShort="OPEN"
          previewAction={
            <LayerPreviewButton
              isPlaying={isPreviewActive}
              onToggle={() => handlePreviewSample()}
              compact
              tooltip="Preview sample"
            />
          }
          onOpen={() => setIsModalOpen(true)}
        />
      )}

      {isModalOpen && (
        <Modal
          isOpen={isModalOpen}
          onClose={() => setIsModalOpen(false)}
          title={`SAMPLER & SLICER${fileName ? ` • ${fileName.toUpperCase()}` : ''}`}
          headerMeta={
            <InstrumentPlayButton
              isPlaying={isPreviewActive}
              onToggle={() => handlePreviewSample()}
              shortcut="Space"
            />
          }
          size="lg"
        >
          <div className="daw-instrument-modal-body">{renderSamplerContent(true)}</div>
        </Modal>
      )}
    </div>
  );
};
