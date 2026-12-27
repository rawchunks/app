import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  FileAudio,
  FileCode2,
  FileMusic,
  FolderArchive,
  Globe,
  Loader2,
  Package,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { defaultSidecarFilename, signExportAudio } from '@/lib/api/provenance';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Tooltip } from '@/components/ui/tooltip';
import { dawEngine } from '@/lib/daw/engine';
import { normalizeBounceAudio } from '@/lib/daw/engine/render';
import {
  encodeWavBlobOffThread,
  encodeWavOffThread,
  encodeWebCodecsAudio,
  isWebCodecsAudioSupported,
  type DitherShape,
} from '@/lib/daw/encode';
import {
  buildAlternatePassBundle,
  buildIamfExportScene,
  buildStemsZipBlob,
  encodeFlacLossless,
  encodeMp3Real,
  exportDawProjectBlob,
  exportMidiBlob,
  exportMusicXmlBlob,
  importDawProject,
  probeIamfPlaybackSupport,
  renderAdmBwfOffThread,
  type AlternatePassEntry,
  type AlternatePassKind,
  type DawProjectMarker,
  type IamfCodec,
  type IamfLoudnessSpec,
  type IamfPlaybackSupport,
  type RenderedSpatialStem,
  type WavBitDepth,
} from '@/lib/daw/interchange';
import { formatTimecode } from '@/lib/daw/snap';
import { hydrateStoreFromLoro, syncStoreToLoro, useDawStore } from '@/lib/daw/store';
import { opfsStore } from '@/lib/daw/worker/pool';
import type { DAWTrack, Marker } from '@/lib/daw/types';
import { ensureMasterChainDevices } from '@/components/daw/toolbox/chain';
import {
  fetchProvenanceDisclosure,
  requestIamfExport,
  type ProvenanceDisclosure,
} from './jobs';

export type ExportFormat =
  | 'wav'
  | 'flac'
  | 'mp3'
  | 'aac'
  | 'opus'
  | 'spatial'
  | 'dawproject'
  | 'stems'
  | 'score';

export type ScoreSubFormat = 'midi' | 'musicxml';
export type ExportScope = 'mix' | 'selection' | 'track';
export type LoudnessPreset = 'none' | 'lufs14' | 'lufs11' | 'lufs9' | 'lufs8' | 'custom';

export interface Props {
  isOpen: boolean;
  onClose: () => void;
  songTitle: string;
  songId?: string;
  songKey?: string;
  activeBranch?: string;
}

const FORMAT_SPECS: ReadonlyArray<{
  id: ExportFormat;
  label: string;
  ext: string;
  sub: string;
  audio: boolean;
  icon: React.ComponentType<{ size?: number }>;
}> = [
  { id: 'wav', label: 'WAV 16/24/32f', ext: 'wav', sub: 'Uncompressed PCM', audio: true, icon: FileAudio },
  { id: 'flac', label: 'FLAC', ext: 'flac', sub: 'Lossless archive', audio: true, icon: FileAudio },
  { id: 'mp3', label: 'MP3', ext: 'mp3', sub: 'Compact stereo', audio: true, icon: FileAudio },
  { id: 'aac', label: 'AAC', ext: 'm4a', sub: 'Streaming stereo', audio: true, icon: FileAudio },
  { id: 'opus', label: 'OPUS', ext: 'webm', sub: 'High-efficiency web', audio: true, icon: FileAudio },
  { id: 'spatial', label: 'SPATIAL AUDIO', ext: 'mp4', sub: '3D spatial & objects', audio: false, icon: Globe },
  { id: 'dawproject', label: 'PROJECT', ext: 'dawproject', sub: 'Multi-DAW bundle', audio: false, icon: Package },
  { id: 'stems', label: 'STEMS ZIP', ext: 'zip', sub: 'Isolated multitracks', audio: false, icon: FolderArchive },
  { id: 'score', label: 'MIDI · XML', ext: 'mid', sub: 'Notes & sheet score', audio: false, icon: FileMusic },
];

const LOUDNESS_PRESETS: ReadonlyArray<{ id: LoudnessPreset; label: string; lufs?: number }> = [
  { id: 'none', label: 'As Mixed' },
  { id: 'lufs14', label: '-14 LUFS', lufs: -14 },
  { id: 'lufs11', label: '-11 LUFS', lufs: -11 },
  { id: 'lufs9', label: '-9 LUFS', lufs: -9 },
  { id: 'lufs8', label: '-8 LUFS', lufs: -8 },
  { id: 'custom', label: 'Custom' },
];

const CEILING_OPTIONS = [-1.0, -0.5, -0.3, -2.0] as const;
const SAMPLE_RATE_OPTIONS = [44100, 48000, 96000] as const;
const DITHER_OPTIONS: ReadonlyArray<{ id: DitherShape; label: string }> = [
  { id: 'none', label: 'OFF' },
  { id: 'tpdf', label: 'TPDF' },
  { id: 'shaped', label: 'SHAPED' },
];
const TAIL_OPTIONS = [0, 2, 4, 8] as const;
export const ALTERNATE_PASS_OPTIONS: ReadonlyArray<{ id: AlternatePassKind; label: string }> = [
  { id: 'full', label: 'Full' },
  { id: 'instrumental', label: 'Instrumental' },
  { id: 'acapella', label: 'Acapella' },
  { id: 'tv', label: 'TV Mix' },
  { id: 'stems', label: 'Stems' },
];
const PROVENANCE_ROWS_PER_PAGE = 3;

type SignedDisclosure = ProvenanceDisclosure & {
  verified?: boolean;
  signed?: boolean;
  c2paManifestId?: string;
};

export function isDisclosureVerified(disclosure: SignedDisclosure | null): boolean {
  if (!disclosure) return false;
  return disclosure.verified === true && Boolean(disclosure.c2paManifestId);
}

function isFilenameChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 48 && c <= 57) ||
    (c >= 97 && c <= 122) ||
    ch === '-' ||
    ch === '_'
  );
}

function sanitizeFilename(raw: string): string {
  const lower = raw.trim().toLowerCase();
  let out = '';
  let prevDash = false;
  for (const ch of lower) {
    if (isFilenameChar(ch)) {
      out += ch;
      prevDash = false;
    } else if (!prevDash && out.length > 0) {
      out += '-';
      prevDash = true;
    }
  }
  while (out.startsWith('-')) out = out.slice(1);
  while (out.endsWith('-')) out = out.slice(0, -1);
  return out || 'rawchunks-export';
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function triggerDirectUrlDownload(url: string, filename: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener noreferrer';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function formatOriginLabel(origin: 'human' | 'composite' | 'ai', kind?: string): string {
  if (origin === 'human') return 'Human Performed';
  if (origin === 'composite') {
    const lower = (kind ?? '').toLowerCase();
    if (lower.includes('stem') || lower.includes('isolate')) return 'Isolated + Mixed';
    return 'Human + Edited';
  }
  return 'AI Assisted';
}

function formatDisclosureSummary(disclosure: ProvenanceDisclosure): string {
  if (disclosure.classification === 'human') return '100% Human Performed';
  if (disclosure.classification === 'composite') return 'Human + Assisted Mix';
  return 'AI Assisted Composition';
}

export function buildAdmBwfLoudnessConfig(
  preset: LoudnessPreset,
  resolvedTargetLufs: number | null,
  ceilingDbTp: number,
): { normMode: 'none' | 'lufs14'; targetLufs?: number; ceilingDbTp?: number } {
  if (preset === 'none' || resolvedTargetLufs === null || !Number.isFinite(resolvedTargetLufs)) {
    return { normMode: 'none' };
  }
  return {
    normMode: 'lufs14',
    targetLufs: resolvedTargetLufs,
    ceilingDbTp,
  };
}

export function buildIamfLoudnessConfig(
  preset: LoudnessPreset,
  resolvedTargetLufs: number | null,
  ceilingDbTp: number,
): IamfLoudnessSpec | null {
  if (preset === 'none' || resolvedTargetLufs === null || !Number.isFinite(resolvedTargetLufs)) {
    return null;
  }
  return {
    integratedLufs: resolvedTargetLufs,
    digitalPeakDbfs: ceilingDbTp,
    truePeakDbtp: ceilingDbTp,
  };
}

export function hasSeparatedStemTracks(tracks: readonly DAWTrack[]): boolean {
  return tracks.some(
    (t) =>
      t.id !== 'master' &&
      t.mounted !== false &&
      !t.muted &&
      !t.mixer?.muted &&
      (t.type === 'stem' || Boolean(t.stemType)),
  );
}

export function resolveExportTargetIds(
  tracks: readonly DAWTrack[],
  scope: ExportScope,
  selectedTrackId?: string,
): string[] {
  if (scope === 'track' && selectedTrackId) {
    return [selectedTrackId];
  }
  const excludeMasterClip = hasSeparatedStemTracks(tracks);
  const audibleIds = tracks
    .filter(
      (t) =>
        (t.id === 'master' ? !excludeMasterClip : !t.muted && !t.mixer?.muted) &&
        t.mounted !== false,
    )
    .map((t) => t.id);
  return audibleIds.length > 0 ? audibleIds : ['master'];
}

function isBackingVocalTrack(t: DAWTrack): boolean {
  const hay = `${t.name} ${t.stemType ?? ''} ${t.layerName ?? ''}`.toLowerCase();
  return (
    hay.includes('backing') ||
    hay.includes('background') ||
    hay.includes('bgv') ||
    hay.includes('harmony') ||
    hay.includes('harmonies') ||
    hay.includes('choir') ||
    hay.includes('adlib') ||
    hay.includes('ad-lib') ||
    hay.includes('bvs')
  );
}

function isVocalTrack(t: DAWTrack): boolean {
  const hay = `${t.name} ${t.stemType ?? ''} ${t.layerName ?? ''}`.toLowerCase();
  return hay.includes('vocal') || hay.includes('vox') || isBackingVocalTrack(t);
}

function isLeadVocalTrack(t: DAWTrack): boolean {
  return isVocalTrack(t) && !isBackingVocalTrack(t);
}

export interface DeliveryPassAvailability {
  available: boolean;
  targetIds: string[];
  reason?: string;
}

export function getDeliveryPassAvailability(
  tracks: readonly DAWTrack[],
  kind: AlternatePassKind,
): DeliveryPassAvailability {
  const audible = tracks.filter((t) => !t.muted && !t.mixer?.muted && t.mounted !== false);
  const masterHasClips = tracks.some(
    (t) => t.id === 'master' && t.mounted !== false && t.clips.length > 0,
  );
  const hasVocalStems = audible.some((t) => t.id !== 'master' && isVocalTrack(t));
  const hasLeadVocals = audible.some((t) => t.id !== 'master' && isLeadVocalTrack(t));

  if (kind === 'acapella') {
    const vocals = audible.filter((t) => t.id !== 'master' && isVocalTrack(t)).map((t) => t.id);
    return vocals.length > 0
      ? { available: true, targetIds: vocals }
      : { available: false, targetIds: [], reason: 'Isolate a vocal track first' };
  }
  if (kind === 'instrumental') {
    const nonVocals = audible.filter((t) => t.id !== 'master' && !isVocalTrack(t)).map((t) => t.id);
    if (nonVocals.length === 0 || (masterHasClips && !hasSeparatedStemTracks(tracks) && !hasVocalStems)) {
      return {
        available: false,
        targetIds: [],
        reason: 'Separate stems first for an instrumental mix',
      };
    }
    return { available: true, targetIds: nonVocals };
  }
  if (kind === 'tv') {
    // TV Mix mutes lead vocals only, retaining backing vocals / harmonies when separated
    const tvTracks = audible.filter((t) => t.id !== 'master' && !isLeadVocalTrack(t)).map((t) => t.id);
    if (!hasLeadVocals || tvTracks.length === 0) {
      return {
        available: false,
        targetIds: [],
        reason: 'Requires separated lead vocal and backing tracks',
      };
    }
    return { available: true, targetIds: tvTracks };
  }
  if (kind === 'stems') {
    const stems = audible.filter((t) => t.id !== 'master').map((t) => t.id);
    return stems.length > 0
      ? { available: true, targetIds: stems }
      : { available: false, targetIds: [], reason: 'Add or separate tracks to export stems' };
  }
  return { available: true, targetIds: resolveExportTargetIds(tracks, 'mix') };
}

export function resolveDeliveryPassTargetIds(
  tracks: readonly DAWTrack[],
  kind: AlternatePassKind,
): string[] {
  return getDeliveryPassAvailability(tracks, kind).targetIds;
}

export function applyLinearGainToChannels(
  channels: readonly Float32Array[],
  gainScalar: number,
): Float32Array[] {
  if (!Number.isFinite(gainScalar) || Math.abs(gainScalar - 1.0) <= 1e-7) {
    return channels.map((ch) => new Float32Array(ch));
  }
  return channels.map((ch) => {
    const out = new Float32Array(ch.length);
    for (let i = 0; i < ch.length; i++) {
      out[i] = ch[i] * gainScalar;
    }
    return out;
  });
}

export async function renderNormalizedBatchStems(params: {
  tracks: readonly DAWTrack[];
  stemIds: readonly string[];
  mixTargetIds: readonly string[];
  startSec: number;
  endSec: number;
  targetLufs: number | null;
  ceilingDbTp: number;
  renderPcm: (
    targetIds: string[],
    startSec: number,
    endSec: number,
  ) => Promise<{ channels: Float32Array[]; sampleRate: number }>;
  normalizeMix?: typeof normalizeBounceAudio;
  encodeWav: (channels: Float32Array[], sampleRate: number) => Promise<Uint8Array>;
}): Promise<{
  stems: Array<{ id: string; name: string; wavBytes: Uint8Array }>;
  mixGainScalar: number;
  mixGainDb: number;
}> {
  let mixGainDb = 0;
  let mixGainScalar = 1.0;

  if (
    params.targetLufs !== null &&
    Number.isFinite(params.targetLufs) &&
    params.mixTargetIds.length > 0
  ) {
    const mixDecoded = await params.renderPcm([...params.mixTargetIds], params.startSec, params.endSec);
    const normFn = params.normalizeMix ?? normalizeBounceAudio;
    const mixNorm = await normFn(mixDecoded.channels, mixDecoded.sampleRate, 'lufs14', {
      targetLufs: params.targetLufs,
      ceilingDbTp: params.ceilingDbTp,
    });
    if (Number.isFinite(mixNorm.gainDb)) {
      mixGainDb = mixNorm.gainDb;
      mixGainScalar = Math.pow(10, mixGainDb / 20);
    }
  }

  const stems: Array<{ id: string; name: string; wavBytes: Uint8Array }> = [];
  for (const stemId of params.stemIds) {
    const tr = params.tracks.find((t) => t.id === stemId);
    const decoded = await params.renderPcm([stemId], params.startSec, params.endSec);
    const scaled = applyLinearGainToChannels(decoded.channels, mixGainScalar);
    const wavBytes = await params.encodeWav(scaled, decoded.sampleRate);
    stems.push({
      id: stemId,
      name: tr?.name || stemId,
      wavBytes,
    });
  }

  return { stems, mixGainScalar, mixGainDb };
}

export async function renderIamfSpatialStems(
  tracks: readonly DAWTrack[],
  startSec: number,
  endSec: number,
  renderTrackPcm: (
    targetIds: string[],
    startSec: number,
    endSec: number,
    sampleRate: number,
  ) => Promise<{ channels: Float32Array[]; sampleRate: number }>,
  encodeStemWav: (
    channels: Float32Array[],
    sampleRate: number,
  ) => Promise<Uint8Array>,
  sampleRate = 48000,
): Promise<Record<string, RenderedSpatialStem>> {
  const renderedStems: Record<string, RenderedSpatialStem> = {};
  const spatialObjectTracks = tracks.filter((t) => {
    if (t.id === 'master' || t.muted || t.mixer?.muted || t.mounted === false) return false;
    const orbitDev = t.devices?.find(
      (d) => d.kind === 'wclap' && d.pluginId === 'space.rawchunks.space' && d.enabled && !d.bypassed,
    );
    return Boolean((t.spatial?.enabled && t.spatial.mode !== 'stereo') || orbitDev);
  });
  const objectIds = new Set(spatialObjectTracks.map((t) => t.id));
  const rawTargets = resolveExportTargetIds(tracks, 'mix');
  const excludeMasterFromBed = hasSeparatedStemTracks(tracks);
  const bedTrackIds = rawTargets.filter(
    (id) => !objectIds.has(id) && !(excludeMasterFromBed && id === 'master'),
  );

  if (bedTrackIds.length > 0) {
    const bedDecoded = await renderTrackPcm(bedTrackIds, startSec, endSec, sampleRate);
    const bedWav = await encodeStemWav(bedDecoded.channels, bedDecoded.sampleRate || sampleRate);
    renderedStems.bed = {
      wavBytes: bedWav,
      channels: bedDecoded.channels.length || 2,
    };
  } else if (objectIds.size > 0) {
    const silentFrames = Math.max(1, Math.round(Math.max(0.01, endSec - startSec) * sampleRate));
    const bedWav = await encodeStemWav(
      [new Float32Array(silentFrames), new Float32Array(silentFrames)],
      sampleRate,
    );
    renderedStems.bed = {
      wavBytes: bedWav,
      channels: 2,
    };
  } else {
    const bedDecoded = await renderTrackPcm(['master'], startSec, endSec, sampleRate);
    const bedWav = await encodeStemWav(bedDecoded.channels, bedDecoded.sampleRate || sampleRate);
    renderedStems.bed = {
      wavBytes: bedWav,
      channels: bedDecoded.channels.length || 2,
    };
  }

  for (const tr of spatialObjectTracks) {
    const objDecoded = await renderTrackPcm([tr.id], startSec, endSec, sampleRate);
    const objWav = await encodeStemWav(objDecoded.channels, objDecoded.sampleRate || sampleRate);
    renderedStems[tr.id] = {
      wavBytes: objWav,
      channels: objDecoded.channels.length || 2,
    };
  }
  return renderedStems;
}

function normalizeArchiveAudioPath(raw: string): string {
  let clean = (raw || '').trim();
  while (clean.startsWith('./') || clean.startsWith('/')) {
    clean = clean.startsWith('./') ? clean.slice(2) : clean.slice(1);
  }
  return clean;
}

function guessAudioMimeFromPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.ogg') || lower.endsWith('.opus')) return 'audio/ogg';
  if (lower.endsWith('.aac') || lower.endsWith('.m4a')) return 'audio/mp4';
  return 'application/octet-stream';
}

export interface HydrateDawProjectOptions {
  songId?: string;
  fallbackBpm: number;
  fallbackTimeSignature: [number, number];
  fallbackDuration: number;
  putAudio?: (key: string, bytes: Uint8Array, contentType: string) => Promise<unknown>;
}

/**
 * Hydrates an imported `.dawproject` archive into OPFS + the live DAW store:
 * persists embedded `audioFiles` to OPFS (rewriting clip URLs to `opfs://<key>`),
 * normalizes master chain devices, and restores timeline `markers`.
 */
export async function hydrateImportedDawProject(
  imported: Awaited<ReturnType<typeof importDawProject>>,
  opts: HydrateDawProjectOptions,
): Promise<{ tracks: DAWTrack[]; markers: Marker[]; hydratedAudioCount: number }> {
  const scopePrefix = (opts.songId || 'local').trim() || 'local';
  const persist =
    opts.putAudio ??
    ((key: string, bytes: Uint8Array, contentType: string) => opfsStore.put(key, bytes, contentType));

  const pathToOpfsKey = new Map<string, string>();
  let hydratedAudioCount = 0;

  for (const [rawPath, bytes] of Object.entries(imported.audioFiles ?? {})) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) continue;
    const normalizedPath = normalizeArchiveAudioPath(rawPath);
    if (!normalizedPath) continue;
    const opfsKey = `dawproject/${scopePrefix}/${normalizedPath}`;
    await persist(opfsKey, bytes, guessAudioMimeFromPath(normalizedPath));
    pathToOpfsKey.set(rawPath, opfsKey);
    pathToOpfsKey.set(normalizedPath, opfsKey);
    hydratedAudioCount += 1;
  }

  const ensuredImported = ensureMasterChainDevices(imported.tracks);
  const hydratedTracks: DAWTrack[] = imported.tracks.map((track) => {
    const nextClips = (track.clips ?? []).map((clip) => {
      const normalizedUrl = normalizeArchiveAudioPath(clip.url);
      const opfsKey = pathToOpfsKey.get(clip.url) ?? pathToOpfsKey.get(normalizedUrl);
      if (!opfsKey) return clip;
      return {
        ...clip,
        url: `opfs://${opfsKey}`,
        opfsKey,
      };
    });
    return {
      ...track,
      ...(track.id === 'master' ? { devices: ensuredImported.devices } : {}),
      clips: nextClips,
    };
  });

  const hydratedMarkers: Marker[] = (imported.markers ?? [])
    .filter((m: DawProjectMarker) => m && Number.isFinite(m.time) && m.time >= 0)
    .map((m: DawProjectMarker, idx: number) => ({
      id: `marker-import-${idx + 1}`,
      label: (m.name || '').trim() || `Marker ${idx + 1}`,
      timeSec: m.time,
      ...(typeof m.color === 'string' && m.color.trim() ? { color: m.color.trim() } : {}),
      custom: true,
    }));

  hydrateStoreFromLoro(
    {
      songId: opts.songId ?? '',
      bpm: imported.bpm || opts.fallbackBpm,
      timeSignature: imported.timeSignature || opts.fallbackTimeSignature,
      duration: imported.duration || opts.fallbackDuration,
      tracks: hydratedTracks,
      markers: hydratedMarkers,
    },
    { recordHistory: true },
  );
  syncStoreToLoro('local:import-project', true);

  return {
    tracks: hydratedTracks,
    markers: hydratedMarkers,
    hydratedAudioCount,
  };
}

function resolveStoredMasterContainer(tracks: readonly DAWTrack[]): {
  ext: string;
  format: ExportFormat;
} {
  const master = tracks.find((t) => t.id === 'master');
  const rawUrl = (master?.originalUrl || master?.clips?.[0]?.url || '').trim();
  const cleanPath = rawUrl.split('?')[0].split('#')[0].toLowerCase();
  if (cleanPath.endsWith('.flac')) return { ext: 'flac', format: 'flac' };
  if (cleanPath.endsWith('.mp3')) return { ext: 'mp3', format: 'mp3' };
  if (cleanPath.endsWith('.m4a') || cleanPath.endsWith('.aac') || cleanPath.endsWith('.mp4')) {
    return { ext: 'm4a', format: 'aac' };
  }
  if (cleanPath.endsWith('.webm') || cleanPath.endsWith('.opus') || cleanPath.endsWith('.ogg')) {
    return { ext: cleanPath.endsWith('.ogg') ? 'ogg' : 'webm', format: 'opus' };
  }
  return { ext: 'wav', format: 'wav' };
}

export const Export: React.FC<Props> = ({
  isOpen,
  onClose,
  songTitle,
  songId,
  songKey,
  activeBranch,
}) => {
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const selection = useDawStore((s) => s.selection);
  const duration = useDawStore((s) => s.duration);
  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const songScore = useDawStore((s) => s.songScore);
  const automationLanes = useDawStore((s) => s.automationLanes);

  const [format, setFormat] = useState<ExportFormat>('wav');
  const [scoreSub, setScoreSub] = useState<ScoreSubFormat>('midi');
  const [wavDepth, setWavDepth] = useState<WavBitDepth>(24);
  const [targetSampleRate, setTargetSampleRate] = useState<44100 | 48000 | 96000>(48000);
  const [ditherShape, setDitherShape] = useState<DitherShape>('tpdf');
  const [tailSec, setTailSec] = useState<0 | 2 | 4 | 8>(0);
  const [admBwfEnabled, setAdmBwfEnabled] = useState<boolean>(false);
  const [deliveryPasses, setDeliveryPasses] = useState<AlternatePassKind[]>([]);
  const [batchExporting, setBatchExporting] = useState<boolean>(false);
  const [flacDepth, setFlacDepth] = useState<16 | 24>(24);
  const [mp3Bitrate, setMp3Bitrate] = useState<192 | 256 | 320>(320);
  const [spatialCodec, setSpatialCodec] = useState<IamfCodec>('flac');
  const [scope, setScope] = useState<ExportScope>('mix');
  const [loudnessPreset, setLoudnessPreset] = useState<LoudnessPreset>('lufs14');
  const [customLufs, setCustomLufs] = useState<number>(-12);
  const [ceilingDbTp, setCeilingDbTp] = useState<number>(-1.0);
  const [exporting, setExporting] = useState(false);
  const [importingProject, setImportingProject] = useState(false);

  // Codec & spatial playback capabilities
  const [aacSupported, setAacSupported] = useState<boolean>(true);
  const [opusSupported, setOpusSupported] = useState<boolean>(true);
  const [spatialSupport, setSpatialSupport] = useState<IamfPlaybackSupport | null>(null);

  // Verified Provenance Certificate state
  const [disclosure, setDisclosure] = useState<SignedDisclosure | null>(null);
  const [loadingDisclosure, setLoadingDisclosure] = useState(false);
  const [downloadingXml, setDownloadingXml] = useState(false);
  const [provPage, setProvPage] = useState(0);
  const [deliveryMode, setDeliveryMode] = useState<'signed' | 'local'>('local');
  const [mobileTab, setMobileTab] = useState<'format' | 'options' | 'credits'>('format');

  const projectInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setMobileTab('format');
    let cancelled = false;
    void Promise.all([
      isWebCodecsAudioSupported('aac').catch((err) => {
        console.warn('[Export] AAC support probe failed:', err);
        return false;
      }),
      isWebCodecsAudioSupported('opus').catch((err) => {
        console.warn('[Export] Opus support probe failed:', err);
        return false;
      }),
      probeIamfPlaybackSupport().catch((err) => {
        console.warn('[Export] Spatial playback probe failed:', err);
        return null;
      }),
    ]).then(([aac, opus, spatial]) => {
      if (cancelled) return;
      setAacSupported(aac);
      setOpusSupported(opus);
      setSpatialSupport(spatial);
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !songId) {
      setDisclosure(null);
      return;
    }
    const controller = new AbortController();
    setLoadingDisclosure(true);
    void fetchProvenanceDisclosure(songId, 'json', { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) {
          setDisclosure(res);
          setProvPage(0);
        }
      })
      .catch((err) => {
        console.warn('[Export] Provenance disclosure unavailable:', err);
        if (!controller.signal.aborted) {
          setDisclosure(null);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoadingDisclosure(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [isOpen, songId]);

  const hasSelection = Boolean(selection && selection.end > selection.start + 0.05);
  const selectedTrack = useMemo(
    () => tracks.find((t) => t.id === selectedTrackId),
    [tracks, selectedTrackId],
  );
  const activeSpec = FORMAT_SPECS.find((s) => s.id === format) ?? FORMAT_SPECS[0];
  const resolvedExt = format === 'score' ? (scoreSub === 'midi' ? 'mid' : 'musicxml') : activeSpec.ext;
  const resolvedTargetLufs = useMemo(() => {
    if (loudnessPreset === 'none') return null;
    if (loudnessPreset === 'custom') {
      return Number.isFinite(customLufs) ? Math.max(-24, Math.min(-4, customLufs)) : -14;
    }
    return LOUDNESS_PRESETS.find((p) => p.id === loudnessPreset)?.lufs ?? -14;
  }, [loudnessPreset, customLufs]);

  const deliveryPassAvailability = useMemo(() => {
    const map = new Map<AlternatePassKind, DeliveryPassAvailability>();
    for (const opt of ALTERNATE_PASS_OPTIONS) {
      map.set(opt.id, getDeliveryPassAvailability(tracks, opt.id));
    }
    return map;
  }, [tracks]);

  useEffect(() => {
    setDeliveryPasses((prev) => {
      const next = prev.filter((kind) => deliveryPassAvailability.get(kind)?.available);
      return next.length === prev.length ? prev : next;
    });
  }, [deliveryPassAvailability]);

  const disclosureVerified = isDisclosureVerified(disclosure);

  const provenanceRows = useMemo(() => {
    if (disclosure && Array.isArray(disclosure.ingredients) && disclosure.ingredients.length > 0) {
      return disclosure.ingredients.map((item) => ({
        id: item.id,
        title: item.title,
        role: item.role,
        badge: formatOriginLabel(item.origin, item.kind),
        origin: item.origin,
      }));
    }
    return [];
  }, [disclosure]);

  const totalProvPages = Math.max(1, Math.ceil(provenanceRows.length / PROVENANCE_ROWS_PER_PAGE));
  const clampedProvPage = Math.min(provPage, totalProvPages - 1);
  const visibleProvRows = provenanceRows.slice(
    clampedProvPage * PROVENANCE_ROWS_PER_PAGE,
    (clampedProvPage + 1) * PROVENANCE_ROWS_PER_PAGE,
  );

  const handleImportProjectFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setImportingProject(true);
    try {
      const buf = await file.arrayBuffer();
      const imported = await importDawProject(new Uint8Array(buf));
      if (!imported || imported.tracks.length === 0) {
        throw new Error('Project file contains no readable tracks');
      }
      const { tracks: hydratedTracks, markers: hydratedMarkers, hydratedAudioCount } =
        await hydrateImportedDawProject(imported, {
          songId,
          fallbackBpm: bpm,
          fallbackTimeSignature: timeSignature,
          fallbackDuration: duration,
        });
      const audioNote = hydratedAudioCount > 0 ? `, ${hydratedAudioCount} audio file${hydratedAudioCount === 1 ? '' : 's'}` : '';
      const markerNote = hydratedMarkers.length > 0 ? `, ${hydratedMarkers.length} marker${hydratedMarkers.length === 1 ? '' : 's'}` : '';
      toast.success(
        `Imported ${hydratedTracks.length} track${hydratedTracks.length === 1 ? '' : 's'}${audioNote}${markerNote}`,
      );
      onClose();
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not import project file'));
    } finally {
      setImportingProject(false);
    }
  };

  const handleDownloadDisclosureXml = async () => {
    if (!songId) {
      toast.info('Save this project first to generate a Disclosure XML file');
      return;
    }
    setDownloadingXml(true);
    try {
      const xml = await fetchProvenanceDisclosure(songId, 'xml');
      const blob = new Blob([xml], { type: 'application/xml; charset=utf-8' });
      downloadBlob(blob, `${sanitizeFilename(songTitle)}-disclosure.xml`);
      toast.success('Downloaded Disclosure XML');
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Disclosure XML unavailable'));
    } finally {
      setDownloadingXml(false);
    }
  };

  const handleDownloadDisclosureJson = async () => {
    if (!songId) {
      toast.info('Save this project first to generate a Provenance Certificate');
      return;
    }
    try {
      const data = disclosure ?? (await fetchProvenanceDisclosure(songId, 'json'));
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json; charset=utf-8' });
      downloadBlob(blob, `${sanitizeFilename(songTitle)}-provenance.json`);
      toast.success('Downloaded Provenance Certificate JSON');
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Provenance Certificate unavailable'));
    }
  };

  // Offline render ALWAYS bounces clean undithered 32-bit float PCM (`ditherBits: 0, ditherShape: 'none'`)
  // without mutating the live AudioWorklet; single-stage dither runs exclusively at final quantization!
  const renderDecodedStereo = async (
    targetIds: string[],
    startSec: number,
    endSec: number,
    sampleRateOverride?: number,
  ): Promise<{ channels: Float32Array[]; sampleRate: number }> => {
    const masterTrack = tracks.find((t) => t.id === 'master');
    const masterMuted = Boolean(masterTrack?.muted || masterTrack?.mixer?.muted);
    return dawEngine.renderPcm(targetIds, endSec, startSec, {
      sampleRate: sampleRateOverride ?? targetSampleRate,
      ditherBits: 0,
      ditherShape: 'none',
      maxTailSec: tailSec,
      ...(masterMuted ? { allowSilence: true } : {}),
    });
  };

  const toggleDeliveryPass = (kind: AlternatePassKind) => {
    const availability = deliveryPassAvailability.get(kind);
    if (!availability?.available) return;
    setDeliveryPasses((prev) =>
      prev.includes(kind) ? prev.filter((item) => item !== kind) : [...prev, kind],
    );
  };

  const handleBatchDeliveryExport = async () => {
    const activePasses = deliveryPasses.filter((kind) => deliveryPassAvailability.get(kind)?.available);
    if (activePasses.length === 0) return;
    setBatchExporting(true);
    try {
      const startSec = scope === 'selection' && hasSelection && selection ? selection.start : 0;
      const endSec =
        scope === 'selection' && hasSelection && selection
          ? selection.end
          : Math.max(duration, 1);
      const entries: AlternatePassEntry[] = [];
      for (const kind of activePasses) {
        const passMeta = ALTERNATE_PASS_OPTIONS.find((p) => p.id === kind);
        const label = passMeta?.label ?? kind;
        const availability = getDeliveryPassAvailability(tracks, kind);
        if (!availability.available || availability.targetIds.length === 0) {
          throw new Error(availability.reason || `${label} pass is unavailable for this session`);
        }
        if (kind === 'stems') {
          const batchResult = await renderNormalizedBatchStems({
            tracks,
            stemIds: availability.targetIds,
            mixTargetIds: resolveExportTargetIds(tracks, 'mix'),
            startSec,
            endSec,
            targetLufs: resolvedTargetLufs,
            ceilingDbTp,
            renderPcm: (ids, sSec, eSec) => renderDecodedStereo(ids, sSec, eSec),
            encodeWav: (ch, sr) =>
              encodeWavOffThread(ch, sr, wavDepth, wavDepth === 32 ? 'none' : ditherShape),
          });
          const stemsZipBlob = buildStemsZipBlob(
            batchResult.stems.map((s) => ({ name: s.name, wavBytes: s.wavBytes })),
          );
          entries.push({
            kind,
            label,
            extension: 'zip',
            bytes: new Uint8Array(await stemsZipBlob.arrayBuffer()),
          });
          continue;
        }
        const ids = availability.targetIds;
        const rendered = await renderDecodedStereo(ids, startSec, endSec);
        let ch = rendered.channels;
        let lufsIntegrated: number | undefined;
        let truePeakDbTp: number | undefined;
        if (resolvedTargetLufs !== null) {
          const norm = await normalizeBounceAudio(ch, rendered.sampleRate, 'lufs14', {
            targetLufs: resolvedTargetLufs,
            ceilingDbTp,
          });
          ch = norm.channels;
          lufsIntegrated = norm.lufsIntegrated;
          truePeakDbTp = norm.truePeakDbTp;
        }
        const wavBytes = await encodeWavOffThread(
          ch,
          rendered.sampleRate,
          wavDepth,
          wavDepth === 32 ? 'none' : ditherShape,
        );
        entries.push({
          kind,
          label,
          extension: 'wav',
          bytes: wavBytes,
          lufsIntegrated,
          truePeakDbTp,
        });
      }
      const zipBlob = buildAlternatePassBundle(songTitle, entries);
      downloadBlob(zipBlob, `${sanitizeFilename(songTitle)}-delivery-pack.zip`);
      toast.success(
        `Exported ${entries.length} delivery pass${entries.length === 1 ? '' : 'es'} (Local Unverified Archive)`,
      );
      onClose();
    } catch (err) {
      console.warn('[Export] Batch alternate-pass export failed:', err);
      toast.error(sanitizeUiError(err, 'Batch delivery export failed'));
    } finally {
      setBatchExporting(false);
    }
  };

  const handleExport = async () => {
    setExporting(true);
    try {
      const baseName = sanitizeFilename(songTitle);

      if (format === 'dawproject') {
        const ensured = ensureMasterChainDevices(tracks);
        const normalizedTracks = tracks.map((t) =>
          t.id === 'master' ? { ...t, devices: ensured.devices } : t,
        );
        const blob = exportDawProjectBlob({
          title: songTitle,
          bpm,
          timeSignature,
          duration,
          tracks: normalizedTracks,
          markers: useDawStore.getState().markers.map((m) => ({
            name: m.label,
            time: m.timeSec,
            ...(m.color ? { color: m.color } : {}),
          })),
        });
        downloadBlob(blob, `${baseName}.dawproject`);
        toast.success('Exported Multi-DAW project archive');
        onClose();
        return;
      }

      if (format === 'score') {
        if (scoreSub === 'midi') {
          const blob = exportMidiBlob(tracks, bpm, timeSignature);
          downloadBlob(blob, `${baseName}.mid`);
          toast.success('Exported Standard MIDI file');
        } else {
          const blob = exportMusicXmlBlob(tracks, bpm, timeSignature, songTitle, songScore);
          downloadBlob(blob, `${baseName}.musicxml`);
          toast.success('Exported MusicXML score');
        }
        onClose();
        return;
      }

      if (format === 'spatial') {
        if (!songId) {
          throw new Error('Save this session before exporting Spatial Audio');
        }
        const spatialEndSec = Math.max(1, duration);
        const renderedStems = await renderIamfSpatialStems(
          tracks,
          0,
          spatialEndSec,
          (ids, sSec, eSec, sr) => renderDecodedStereo(ids, sSec, eSec, sr),
          (ch, sr) => encodeWavOffThread(ch, sr, 24, 'none'),
          48000,
        );
        const iamfLoudness = buildIamfLoudnessConfig(loudnessPreset, resolvedTargetLufs, ceilingDbTp);
        const scene = buildIamfExportScene(
          {
            title: songTitle,
            duration: spatialEndSec,
            tracks,
          },
          renderedStems,
          {
            codec: spatialCodec,
            sampleRate: 48000,
            bitDepth: 24,
            ...(iamfLoudness ? { loudness: iamfLoudness } : {}),
          },
        );
        const response = await requestIamfExport(songId, scene);
        triggerDirectUrlDownload(response.url, `${baseName}-spatial.mp4`);
        toast.success(
          `Exported Spatial Audio (${response.objectCount} 3D object${response.objectCount === 1 ? '' : 's'})`,
        );
        onClose();
        return;
      }

      const startSec = scope === 'selection' && hasSelection && selection ? selection.start : 0;
      const endSec =
        scope === 'selection' && hasSelection && selection
          ? selection.end
          : Math.max(duration, 1);

      if (format === 'stems') {
        const stemTracks = tracks.filter(
          (t) => t.id !== 'master' && !t.muted && !t.mixer?.muted && t.mounted !== false,
        );
        const targets = stemTracks.length > 0 ? stemTracks : tracks.slice(0, 1);
        const renderedStems: Array<{ name: string; wavBytes: Uint8Array }> = [];
        for (const tr of targets) {
          const decoded = await renderDecodedStereo([tr.id], startSec, endSec);
          const wavBytes = await encodeWavOffThread(
            decoded.channels,
            decoded.sampleRate,
            wavDepth,
            wavDepth === 32 ? 'none' : ditherShape,
          );
          renderedStems.push({
            name: tr.name || tr.id,
            wavBytes,
          });
        }
        const zipBlob = buildStemsZipBlob(renderedStems);
        downloadBlob(zipBlob, `${baseName}-stems.zip`);
        toast.success(`Exported ${renderedStems.length} isolated stems (Local Unverified Archive)`);
        onClose();
        return;
      }

      const targetIds = resolveExportTargetIds(tracks, scope, selectedTrack?.id);

      if (format === 'wav' && admBwfEnabled) {
        const admLoudness = buildAdmBwfLoudnessConfig(loudnessPreset, resolvedTargetLufs, ceilingDbTp);
        const admBytes = await renderAdmBwfOffThread({
          tracks,
          targetIds,
          startSec,
          endSec,
          sampleRate: targetSampleRate,
          title: songTitle,
          bpm,
          ditherShape,
          maxTailSec: tailSec,
          ...admLoudness,
          automationLanes,
        });
        const admAb = admBytes.buffer.slice(
          admBytes.byteOffset,
          admBytes.byteOffset + admBytes.byteLength,
        ) as ArrayBuffer;
        const admBlob = new Blob([admAb], { type: 'audio/wav' });
        const suffix =
          scope === 'selection'
            ? '-region'
            : scope === 'track' && selectedTrack
              ? `-${sanitizeFilename(selectedTrack.name)}`
              : '';
        const admFilename = `${baseName}${suffix}.adm.wav`;
        downloadBlob(admBlob, admFilename);
        toast.success('Exported ADM BWF Spatial Master (Local Unverified Render)');
        onClose();
        return;
      }

      const outExt = resolvedExt;
      const canSignCurrentRelease = Boolean(
        songId && disclosureVerified && activeSpec.audio && scope === 'mix' && !admBwfEnabled,
      );
      if (canSignCurrentRelease && deliveryMode === 'signed' && songId) {
        const signed = await signExportAudio({
          songId,
          title: songTitle,
          mode: 'auto',
        });
        const cleanMime = (signed.blob.type || '').split(';')[0].trim().toLowerCase();
        const mimeExtMap: Record<string, string> = {
          'audio/wav': 'wav',
          'audio/x-wav': 'wav',
          'audio/wave': 'wav',
          'audio/flac': 'flac',
          'audio/x-flac': 'flac',
          'audio/mpeg': 'mp3',
          'audio/mp3': 'mp3',
          'audio/mp4': 'm4a',
          'audio/m4a': 'm4a',
          'audio/aac': 'm4a',
          'audio/ogg': 'ogg',
          'audio/opus': 'ogg',
          'audio/webm': 'webm',
        };
        const actualExt = signed.extension || mimeExtMap[cleanMime] || storedMasterContainer.ext;
        const outFilename = `${baseName}.${actualExt}`;
        if (signed.mode === 'sidecar') {
          downloadBlob(signed.blob, signed.sidecarFilename || defaultSidecarFilename(outFilename));
          toast.success(`Exported Signed Sidecar (${actualExt.toUpperCase()})`);
        } else {
          downloadBlob(signed.blob, outFilename);
          toast.success(`Exported Signed Release (${actualExt.toUpperCase()})`);
        }
        onClose();
        return;
      }

      const { channels: rawChannels, sampleRate } = await renderDecodedStereo(targetIds, startSec, endSec);

      let channels = rawChannels;
      let loudnessNote = '';
      if (resolvedTargetLufs !== null) {
        const normalized = await normalizeBounceAudio(rawChannels, sampleRate, 'lufs14', {
          targetLufs: resolvedTargetLufs,
          ceilingDbTp,
        });
        channels = normalized.channels;
        if (Number.isFinite(normalized.lufsIntegrated) && normalized.lufsIntegrated > -90) {
          loudnessNote = ` (${normalized.lufsIntegrated.toFixed(1)} LUFS · ${normalized.truePeakDbTp.toFixed(1)} dBTP)`;
        }
      }

      let outBlob: Blob;
      let detailNote = loudnessNote;
      if (format === 'wav') {
        outBlob = await encodeWavBlobOffThread(
          channels,
          sampleRate,
          wavDepth,
          wavDepth === 32 ? 'none' : ditherShape,
        );
      } else if (format === 'flac') {
        const res = await encodeFlacLossless(channels, sampleRate, flacDepth);
        outBlob = res.blob;
        const savedPct = Math.max(0, Math.round((1 - res.compressionRatio) * 100));
        if (!detailNote && savedPct > 0) detailNote = ` (${savedPct}% compressed)`;
      } else if (format === 'mp3') {
        outBlob = await encodeMp3Real(channels, sampleRate, mp3Bitrate);
      } else if (format === 'aac') {
        outBlob = await encodeWebCodecsAudio(channels, sampleRate, 'aac', 256_000);
      } else {
        outBlob = await encodeWebCodecsAudio(channels, sampleRate, 'opus', 192_000);
      }

      const suffix =
        scope === 'selection'
          ? '-region'
          : scope === 'track' && selectedTrack
            ? `-${sanitizeFilename(selectedTrack.name)}`
            : '';
      const outFilename = `${baseName}${suffix}.${outExt}`;
      downloadBlob(outBlob, outFilename);
      toast.success(`Exported ${activeSpec.label}${detailNote} (Local Unverified Render)`);
      onClose();
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Export failed'));
    } finally {
      setExporting(false);
    }
  };

  const storedMasterContainer = useMemo(() => resolveStoredMasterContainer(tracks), [tracks]);
  const isLocalArchiveFormat =
    format === 'stems' || format === 'dawproject' || format === 'score';
  const canSignRelease = Boolean(
    songId && disclosureVerified && activeSpec.audio && scope === 'mix' && !admBwfEnabled,
  );
  const effectiveDeliveryMode: 'signed' | 'local' = canSignRelease ? deliveryMode : 'local';
  const exportActionExt = effectiveDeliveryMode === 'signed' ? storedMasterContainer.ext : resolvedExt;
  const showsSignedSeal =
    disclosureVerified && !isLocalArchiveFormat && (!activeSpec.audio || effectiveDeliveryMode === 'signed');

  const headerMeta = (
    <div className="c1-export-hdr-meta">
      <span className="c1-key-pill">
        {songKey ? `${songKey} · ` : ''}
        {Math.round(bpm)} BPM · {formatTimecode(duration, false)}
      </span>
      <span className={`c1-prov-seal-pill ${showsSignedSeal ? '' : 'is-unverified'}`}>
        {showsSignedSeal ? <ShieldCheck size={11} /> : <AlertCircle size={11} />}
        <span>
          {showsSignedSeal
            ? 'Verified Provenance'
            : isLocalArchiveFormat
              ? 'Unverified Local Archive'
              : 'Unverified Local Export'}
        </span>
      </span>
    </div>
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="EXPORT & PROVENANCE"
      headerMeta={headerMeta}
      size="lg"
      className="c1-export-modal"
    >
      <div className="c1-modal-stack c1-export-stack" data-mobile-tab={mobileTab}>
        <div className="c1-export-mobile-tabs" role="tablist" aria-label="Export sections">
          <button
            type="button"
            role="tab"
            aria-selected={mobileTab === 'format'}
            className={`c1-modal-tab ${mobileTab === 'format' ? 'active' : ''}`}
            onClick={() => setMobileTab('format')}
          >
            FORMAT
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobileTab === 'options'}
            className={`c1-modal-tab ${mobileTab === 'options' ? 'active' : ''}`}
            onClick={() => setMobileTab('options')}
          >
            OPTIONS
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobileTab === 'credits'}
            className={`c1-modal-tab ${mobileTab === 'credits' ? 'active' : ''}`}
            onClick={() => setMobileTab('credits')}
          >
            PROVENANCE ({provenanceRows.length})
          </button>
        </div>

        <div className="c1-export-pane-main">
          <div className="c1-export-pane-format">
            <div className="c1-export-head-bar">
              <span className="c1-export-lbl">EXPORT FORMAT (9 FORMATS)</span>
              <span className="c1-export-sub-note">
                {(targetSampleRate / 1000).toFixed(targetSampleRate === 44100 ? 1 : 0)} kHz
                <span className="c1-desktop-only">&nbsp;·&nbsp;Phase-Aligned Offline Render</span>
                {activeBranch ? ` · ${activeBranch}` : ''}
              </span>
            </div>

            <div className="c1-export-grid" role="radiogroup" aria-label="Export format">
              {FORMAT_SPECS.map((spec) => {
                const Icon = spec.icon;
                const active = format === spec.id;
                const disabled =
                  (spec.id === 'aac' && !aacSupported) || (spec.id === 'opus' && !opusSupported);
                return (
                  <button
                    key={spec.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={disabled}
                    className={`c1-export-tile ${active ? 'active' : ''}`}
                    onClick={() => {
                      setFormat(spec.id);
                      if (deliveryMode === 'signed' && spec.id !== storedMasterContainer.format) {
                        setDeliveryMode('local');
                      }
                    }}
                  >
                    <div className="c1-export-tile-top">
                      <Icon size={13} />
                      <span>{spec.label}</span>
                    </div>
                    <span className="c1-export-tile-sub">
                      {disabled ? 'Unavailable on this browser' : spec.sub}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="c1-export-mobile-spec-note">
              <span>{activeSpec.sub}</span>
            </div>

            {format === 'wav' && (
              <div className="c1-export-options c1-export-primary-opt">
                <div className="c1-export-row c1-export-row-bitdepth">
                  <span className="c1-export-lbl">BIT DEPTH</span>
                  <div className="c1-export-pills c1-export-pills-bitdepth">
                    {([16, 24, 32] as const).map((d) => (
                      <Tooltip
                        key={d}
                        title={d === 32 ? '32-bit Float WAV' : d === 16 ? '16-bit PCM WAV' : '24-bit PCM WAV'}
                        description={
                          d === 32
                            ? '32-bit floating-point mastering file'
                            : d === 16
                              ? '16-bit release PCM'
                              : '24-bit studio PCM'
                        }
                      >
                        <button
                          type="button"
                          className={`c1-btn c1-btn-xs ${wavDepth === d && !admBwfEnabled ? 'c1-btn-green' : ''}`}
                          onClick={() => {
                            setWavDepth(d);
                            setAdmBwfEnabled(false);
                          }}
                        >
                          {d === 32 ? '32-BIT FLOAT' : `${d}-BIT`}
                        </button>
                      </Tooltip>
                    ))}
                    <Tooltip title="ADM BWF Spatial Master" description="24-bit RF64 broadcast wave with embedded spatial bed/object metadata">
                      <button
                        type="button"
                        className={`c1-btn c1-btn-xs ${admBwfEnabled ? 'c1-btn-cyan' : ''}`}
                        aria-pressed={admBwfEnabled}
                        onClick={() => setAdmBwfEnabled((v) => !v)}
                      >
                        ADM BWF
                      </button>
                    </Tooltip>
                  </div>
                </div>
              </div>
            )}

            {format === 'flac' && (
              <div className="c1-export-options c1-export-primary-opt">
                <div className="c1-export-row">
                  <span className="c1-export-lbl">BIT DEPTH</span>
                  <div className="c1-export-pills">
                    {([16, 24] as const).map((d) => (
                      <button
                        key={d}
                        type="button"
                        className={`c1-btn c1-btn-xs ${flacDepth === d ? 'c1-btn-green' : ''}`}
                        onClick={() => setFlacDepth(d)}
                      >
                        {d}-BIT
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {format === 'mp3' && (
              <div className="c1-export-options c1-export-primary-opt">
                <div className="c1-export-row">
                  <span className="c1-export-lbl">BITRATE</span>
                  <div className="c1-export-pills">
                    {([192, 256, 320] as const).map((br) => (
                      <button
                        key={br}
                        type="button"
                        className={`c1-btn c1-btn-xs ${mp3Bitrate === br ? 'c1-btn-green' : ''}`}
                        onClick={() => setMp3Bitrate(br)}
                      >
                        {br} KBPS
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {format === 'spatial' && (
              <div className="c1-export-options c1-export-primary-opt">
                <div className="c1-export-row">
                  <span className="c1-export-lbl">SPATIAL CODEC</span>
                  <div className="c1-export-pills">
                    {(
                      [
                        { id: 'flac', label: 'LOSSLESS' },
                        { id: 'lpcm', label: 'STUDIO PCM' },
                        { id: 'opus', label: 'STREAMING' },
                      ] as const
                    ).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`c1-btn c1-btn-xs ${spatialCodec === item.id ? 'c1-btn-green' : ''}`}
                        onClick={() => setSpatialCodec(item.id)}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="c1-export-row">
                  <span className="c1-export-lbl">3D PLAYBACK</span>
                  <span className="c1-export-sub-note">
                    {spatialSupport?.supported && spatialSupport.playbackMode === 'native'
                      ? 'Native 3D spatial playback supported on this browser'
                      : 'Includes 3D spatial stereo mixdown for universal headphones'}
                  </span>
                </div>
              </div>
            )}

            {format === 'dawproject' && (
              <div className="c1-export-options c1-export-primary-opt">
                <div className="c1-export-row">
                  <span className="c1-export-lbl">ROUND-TRIP</span>
                  <div className="c1-export-pills">
                    <input
                      ref={projectInputRef}
                      type="file"
                      accept=".dawproject,.zip"
                      className="c1-sr-file-input"
                      aria-label="Import Multi-DAW project file"
                      onChange={(e) => void handleImportProjectFile(e)}
                    />
                    <button
                      type="button"
                      className="c1-btn c1-btn-xs c1-btn-cyan"
                      disabled={importingProject || exporting}
                      onClick={() => projectInputRef.current?.click()}
                    >
                      {importingProject ? <Loader2 size={10} className="song-spin" /> : <Upload size={10} />}
                      <span>{importingProject ? 'IMPORTING…' : 'IMPORT .DAWPROJECT'}</span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {format === 'score' && (
              <div className="c1-export-options c1-export-primary-opt">
                <div className="c1-export-row">
                  <span className="c1-export-lbl">FILE TYPE</span>
                  <div className="c1-export-pills">
                    <button
                      type="button"
                      className={`c1-btn c1-btn-xs ${scoreSub === 'midi' ? 'c1-btn-green' : ''}`}
                      onClick={() => setScoreSub('midi')}
                    >
                      <FileMusic size={10} />
                      <span>MIDI (.mid)</span>
                    </button>
                    <button
                      type="button"
                      className={`c1-btn c1-btn-xs ${scoreSub === 'musicxml' ? 'c1-btn-green' : ''}`}
                      onClick={() => setScoreSub('musicxml')}
                    >
                      <FileCode2 size={10} />
                      <span>MusicXML (.musicxml)</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {(activeSpec.audio || format === 'stems' || format === 'spatial') && (
            <div className="c1-export-options c1-export-pane-options">
              {format === 'wav' && (
                <>
                  <div className="c1-export-row c1-export-row-rate">
                    <span className="c1-export-lbl">SAMPLE RATE</span>
                    <div className="c1-export-pills c1-export-pills-3">
                      {SAMPLE_RATE_OPTIONS.map((sr) => (
                        <button
                          key={sr}
                          type="button"
                          className={`c1-btn c1-btn-xs ${targetSampleRate === sr ? 'c1-btn-cyan' : ''}`}
                          onClick={() => setTargetSampleRate(sr)}
                        >
                          {sr === 44100 ? '44.1k' : sr === 48000 ? '48k' : '96k'}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="c1-export-row c1-export-row-dither">
                    <span className="c1-export-lbl">DITHER</span>
                    <div className="c1-export-pills c1-export-pills-3">
                      {DITHER_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          className={`c1-btn c1-btn-xs ${ditherShape === opt.id ? 'c1-btn-green' : ''}`}
                          onClick={() => setDitherShape(opt.id)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="c1-export-row c1-export-row-tail">
                    <span className="c1-export-lbl">TAIL</span>
                    <div className="c1-export-pills c1-export-pills-4">
                      {TAIL_OPTIONS.map((sec) => (
                        <button
                          key={sec}
                          type="button"
                          className={`c1-btn c1-btn-xs ${tailSec === sec ? 'c1-btn-cyan' : ''}`}
                          onClick={() => setTailSec(sec)}
                        >
                          {sec === 0 ? '0s TAIL' : `+${sec}s`}
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}

              {(activeSpec.audio || format === 'stems') && (
                <div className="c1-export-row">
                  <span className="c1-export-lbl">RANGE</span>
                  <div className="c1-export-pills">
                    <button
                      type="button"
                      className={`c1-btn c1-btn-xs ${scope === 'mix' ? 'c1-btn-cyan' : ''}`}
                      onClick={() => setScope('mix')}
                    >
                      FULL MIX ({formatTimecode(duration, false)})
                    </button>
                    <button
                      type="button"
                      disabled={!hasSelection}
                      className={`c1-btn c1-btn-xs ${scope === 'selection' ? 'c1-btn-cyan' : ''}`}
                      onClick={() => setScope('selection')}
                    >
                      {hasSelection && selection
                        ? `REGION ${formatTimecode(selection.start, false)}–${formatTimecode(selection.end, false)}`
                        : 'SELECTION'}
                    </button>
                    {selectedTrack && selectedTrack.id !== 'master' && format !== 'stems' && (
                      <button
                        type="button"
                        className={`c1-btn c1-btn-xs ${scope === 'track' ? 'c1-btn-cyan' : ''}`}
                        onClick={() => setScope('track')}
                      >
                        {selectedTrack.name.toUpperCase()}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {(activeSpec.audio || format === 'spatial') && (
                <>
                  <div className="c1-export-row">
                    <span className="c1-export-lbl">LOUDNESS</span>
                    <div className="c1-export-pills c1-export-pills-3">
                      {LOUDNESS_PRESETS.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          className={`c1-btn c1-btn-xs ${loudnessPreset === item.id ? 'c1-btn-green' : ''}`}
                          onClick={() => setLoudnessPreset(item.id)}
                        >
                          {item.label}
                        </button>
                      ))}
                      {loudnessPreset === 'custom' && (
                        <label className="c1-lufs-custom">
                          <input
                            type="number"
                            aria-label="Custom loudness target in LUFS"
                            min={-24}
                            max={-4}
                            step={0.5}
                            value={customLufs}
                            onChange={(e) => setCustomLufs(Number(e.target.value))}
                            className="c1-lufs-input"
                          />
                          <span>LUFS</span>
                        </label>
                      )}
                    </div>
                  </div>

                  <div className="c1-export-row">
                    <span className="c1-export-lbl">TRUE-PEAK CEILING (dBTP)</span>
                    <div className="c1-export-pills c1-export-pills-4">
                      {CEILING_OPTIONS.map((ceil) => (
                        <button
                          key={ceil}
                          type="button"
                          className={`c1-btn c1-btn-xs ${ceilingDbTp === ceil ? 'c1-btn-cyan' : ''}`}
                          onClick={() => setCeilingDbTp(ceil)}
                        >
                          {ceil.toFixed(1)} dBTP
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="c1-export-row">
                    <span className="c1-export-lbl">ALT PASSES</span>
                    <div className="c1-export-pills c1-export-pills-3">
                      {ALTERNATE_PASS_OPTIONS.map((pass) => {
                        const avail = deliveryPassAvailability.get(pass.id);
                        const disabled = !avail?.available;
                        const active = !disabled && deliveryPasses.includes(pass.id);
                        const btn = (
                          <button
                            key={pass.id}
                            type="button"
                            className={`c1-btn c1-btn-xs ${active ? 'c1-btn-green' : ''}`}
                            aria-pressed={active}
                            disabled={disabled}
                            onClick={() => toggleDeliveryPass(pass.id)}
                          >
                            {pass.label}
                          </button>
                        );
                        return disabled && avail?.reason ? (
                          <Tooltip key={pass.id} title={`${pass.label} Unavailable`} description={avail.reason}>
                            {btn}
                          </Tooltip>
                        ) : (
                          btn
                        );
                      })}
                      {deliveryPasses.length > 0 && (
                        <Tooltip
                          title="Local Delivery Archive"
                          description="Bundles selected alternate passes into an unsigned local ZIP archive"
                        >
                          <button
                            type="button"
                            className="c1-btn c1-btn-xs c1-btn-cyan"
                            disabled={batchExporting || exporting}
                            onClick={() => void handleBatchDeliveryExport()}
                          >
                            {batchExporting ? 'PACKING…' : `EXPORT LOCAL PACK (${deliveryPasses.length})`}
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        {/* Verified Provenance Certificate Card (Screen 08) */}
        <div className="c1-prov-card c1-export-pane-credits">
          <div className="c1-prov-head">
            <span className="c1-prov-title">
              <ShieldCheck size={12} />
              <span>PROVENANCE CERTIFICATE &amp; RELEASE CREDITS</span>
            </span>
            <div className="c1-diff-controls">
              <span className={`c1-prov-seal-badge ${disclosureVerified ? '' : 'is-unverified'}`}>
                {disclosureVerified ? <CheckCircle2 size={10} /> : <AlertCircle size={10} />}
                <span>
                  {disclosureVerified && disclosure
                    ? formatDisclosureSummary(disclosure)
                    : 'No Signed Disclosure'}
                </span>
              </span>
              {totalProvPages > 1 && (
                <div className="c1-pager">
                  <button
                    type="button"
                    className="c1-btn c1-btn-xs"
                    disabled={clampedProvPage <= 0}
                    onClick={() => setProvPage((p) => Math.max(0, p - 1))}
                    aria-label="Previous credits page"
                  >
                    <ChevronLeft size={10} />
                  </button>
                  <span>
                    {clampedProvPage + 1}/{totalProvPages}
                  </span>
                  <button
                    type="button"
                    className="c1-btn c1-btn-xs"
                    disabled={clampedProvPage >= totalProvPages - 1}
                    onClick={() => setProvPage((p) => Math.min(totalProvPages - 1, p + 1))}
                    aria-label="Next credits page"
                  >
                    <ChevronRight size={10} />
                  </button>
                </div>
              )}
            </div>
          </div>

          {loadingDisclosure ? (
            <div className="c1-list-empty">Loading verified stem credits…</div>
          ) : visibleProvRows.length === 0 ? (
            <div className="c1-list-empty">
              Unverified local export — save a signed release snapshot to attach stem provenance credits.
            </div>
          ) : (
            <div className="c1-prov-rows">
              {visibleProvRows.map((row) => (
                <div key={row.id} className="c1-prov-row">
                  <span className="c1-prov-row-name">{row.title}</span>
                  <span className={`c1-prov-origin-pill is-${row.origin}`}>{row.badge}</span>
                </div>
              ))}
            </div>
          )}

          <div className="c1-prov-actions">
            {activeSpec.audio && songId && (
              <div className="c1-export-pills" role="group" aria-label="Signing mode">
                <Tooltip
                  title={canSignRelease ? 'Signed Release Audio' : 'Verified Full Mix Required'}
                  description={
                    canSignRelease
                      ? 'Signs and downloads the verified stored release audio from the server'
                      : 'Requires a verified release snapshot and Full Mix scope (local selections, single tracks, and ADM BWF export as local renders)'
                  }
                >
                  <button
                    type="button"
                    className={`c1-btn c1-btn-xs ${effectiveDeliveryMode === 'signed' ? 'c1-btn-green' : ''}`}
                    disabled={!canSignRelease}
                    onClick={() => {
                      setFormat(storedMasterContainer.format);
                      setDeliveryMode('signed');
                    }}
                  >
                    <ShieldCheck size={10} />
                    <span>SIGNED RELEASE ({storedMasterContainer.ext.toUpperCase()})</span>
                  </button>
                </Tooltip>
                <button
                  type="button"
                  className={`c1-btn c1-btn-xs ${effectiveDeliveryMode === 'local' ? 'c1-btn-cyan' : ''}`}
                  onClick={() => setDeliveryMode('local')}
                >
                  <span>LOCAL RENDER</span>
                </button>
              </div>
            )}
            <Tooltip
              title={disclosureVerified ? 'Download Disclosure XML' : 'Signed Disclosure Required'}
              description={
                disclosureVerified
                  ? 'Export signed provenance disclosure XML'
                  : 'Save a signed release snapshot first to generate Disclosure XML'
              }
            >
              <button
                type="button"
                className="c1-btn c1-btn-xs c1-btn-cyan"
                disabled={downloadingXml || !songId || !disclosureVerified}
                onClick={() => void handleDownloadDisclosureXml()}
              >
                <Download size={10} />
                <span>{downloadingXml ? 'PREPARING…' : 'Disclosure XML'}</span>
              </button>
            </Tooltip>
            <Tooltip
              title={disclosureVerified ? 'Download Certificate JSON' : 'Signed Disclosure Required'}
              description={
                disclosureVerified
                  ? 'Export signed provenance certificate JSON'
                  : 'Save a signed release snapshot first to download Certificate JSON'
              }
            >
              <button
                type="button"
                className="c1-btn c1-btn-xs"
                disabled={!songId || !disclosureVerified}
                onClick={() => void handleDownloadDisclosureJson()}
              >
                <Download size={10} />
                <span>Certificate JSON</span>
              </button>
            </Tooltip>
          </div>
        </div>

        <div className="modal-footer-row c1-export-footer">
          <span className="c1-export-footer-meta">
            {(targetSampleRate / 1000).toFixed(targetSampleRate === 44100 ? 1 : 0)} kHz ·{' '}
            {resolvedTargetLufs !== null ? `${resolvedTargetLufs} LUFS` : 'As Mixed'} · Ceiling{' '}
            {ceilingDbTp.toFixed(1)} dBTP
          </span>
          <div className="c1-diff-controls">
            <Button size="sm" variant="ghost" onClick={onClose} disabled={exporting}>
              CANCEL
            </Button>
            <Button size="sm" variant="primary" onClick={() => void handleExport()} disabled={exporting}>
              {exporting ? <Loader2 size={13} className="song-spin" /> : <Download size={13} />}
              <span>
                {exporting
                  ? 'RENDERING…'
                  : effectiveDeliveryMode === 'signed'
                    ? `DOWNLOAD SIGNED .${exportActionExt.toUpperCase()}`
                    : `RENDER & EXPORT .${exportActionExt.toUpperCase()}`}
              </span>
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
};
