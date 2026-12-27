import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api } from '@/lib/api/client';
import { sanitizeUiError } from '@/lib/api/errors';
import { isolateStems, submitEdit, uploadWav } from '@/lib/api/editing';
import { UnpaidError, watch } from '@/lib/api/stream';
import { parseWav } from '@/lib/audio/decode';
import { SHARP_NOTES } from '@/lib/audio/theory';
import { openGate } from '@/lib/gate';
import { alignEditorLyrics, fetchEditorLyrics, syncEditorLyrics } from '@/lib/lyrics/api';
import { shouldSyncPolledLyrics } from '../lyrics/align';
import { encodeFlacLossless } from '@/lib/daw/encode';
import { buildCompClipsFromLanes, stripClipBuffer } from '@/lib/daw/clips';
import { editingClient } from '@/lib/daw/client';
import { dawEngine } from '@/lib/daw/engine';
import { isSeparableExtract, resolveEditCredits } from '@/lib/daw/pricing';
import { secondsPerBar } from '@/lib/daw/snap';
import { useStore } from '@/lib/store';
import { useDawStore, syncStoreToLoro, isMasterLocallyModified } from '@/lib/daw/store';
import {
  clips as buildTakeClips,
  interval,
  isFullSongTake,
  isLayerTake,
  layerTrackName,
  source,
  sourceInterval,
  taskLabel,
} from '@/lib/daw/takes';
import {
  isMasterClipsModified,
  isSectionEditMixerModified,
  isTrackSynthModified,
  mergeIntervals,
  type DAWClip,
  type DAWState,
  type DAWTrack,
  type PianoRollNote,
  type SequencerVoice,
  type Take,
  type TakeLane,
} from '@/lib/daw/types';
import type { Options } from '@/hooks/use-options';
import { useCheck } from '@/hooks/use-check';
import { useSession } from '@/hooks/use-session';
import type { RemixMode, Scope, Song, SpacePreset, Task } from '@/lib/schema';
import {
  SPACE_PRESET_COORDS,
  resolveVoiceParams,
  resolveVoiceTargetTrackId,
  taskSupportsVoice,
  type ResolvedVoiceParams,
} from '../deck/params';

export type Phase6SeparatorMode = '6stem' | 'drum_kit' | 'dereverb' | 'debleed';

export const PHASE6_SEPARATOR_STEMS: Readonly<Record<'6stem' | 'drum_kit' | 'dereverb' | 'debleed', readonly string[]>> = {
  '6stem': ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other'],
  drum_kit: ['kick', 'snare', 'toms', 'hihat', 'cymbals', 'room_residual'],
  dereverb: ['dry', 'reverb'],
  debleed: ['clean', 'bleed'],
} as const;

export interface IsolateStemsOptions {
  stemType?: string;
  separatorMode?: Phase6SeparatorMode;
  mimoPasses?: 1 | 2 | 3;
  srcAudioUrl?: string;
}

export interface SectionLayoutInput {
  label: string;
  startBar: number;
  endBar: number;
  chords?: string[];
  activeTracks?: string[];
  startSec?: number;
  endSec?: number;
}

export interface DrumMidiOnset {
  time_sec?: number;
  timeSec?: number;
  velocity?: number;
  piece?: string;
  midi_note?: number;
  midiNote?: number;
  beat_phase?: number;
  beatPhase?: number;
}

export interface IamfOarKeyframeInput {
  timeSec: number;
  azimuthDeg: number;
  elevationDeg: number;
  distance?: number;
  spread?: number;
  interpolation?: 'INTER_BEZIER' | 'LINEAR' | 'STEP';
  controlPointTime?: number;
  controlPointAzimuthDeg?: number;
  controlPointElevationDeg?: number;
}

export interface IamfBedInput {
  kind?: 'stereo' | 'hoa';
  order?: 1 | 2 | 3;
  label?: string;
  gainDb?: number;
  audioUrl?: string;
  audioBase64?: string;
}

export interface IamfObjectInput {
  id: string;
  name: string;
  gainDb?: number;
  azimuthDeg?: number;
  elevationDeg?: number;
  distance?: number;
  spread?: number;
  keyframes?: IamfOarKeyframeInput[];
  audioUrl?: string;
  audioBase64?: string;
}

export interface IamfLoudnessInput {
  integratedLufs?: number;
  digitalPeakDbfs?: number;
  truePeakDbtp?: number;
}

export interface IamfExportSceneInput {
  title?: string;
  profile?: 'Base-Advanced' | 'Advanced-2';
  codec?: 'lpcm' | 'flac' | 'opus';
  sampleRate?: 44100 | 48000 | 96000;
  bitDepth?: 16 | 24;
  durationSec?: number;
  bed?: IamfBedInput;
  objects?: IamfObjectInput[];
  loudness?: IamfLoudnessInput;
}

export interface IamfExportResponse {
  url: string;
  format: string;
  profile: 'Base-Advanced' | 'Advanced-2';
  codec: 'lpcm' | 'flac' | 'opus';
  channels: number;
  objectCount: number;
  bytes: number;
  durationSec: number;
  sha256: string;
  c2paSigned: boolean;
}

export type ProvenanceDisclosureFormat = 'json' | 'xml';

export interface ProvenanceDisclosure {
  schema: string;
  ernVersion: string;
  c2paSpecVersion: string;
  generatedAt: string;
  songId: string;
  title: string;
  creator: string;
  branch: { id: string; name: string } | null;
  snapshot: { id: string; merkleRoot: string; provenance: string; createdAt: string } | null;
  classification: 'human' | 'composite' | 'ai';
  c2paDigitalSourceType: string;
  aiDisclosure: {
    containsAi: boolean;
    vocals: 'human' | 'ai-assisted' | 'ai-generated' | 'none';
    instrumentation: 'human' | 'ai-assisted' | 'ai-generated' | 'none';
    composition: 'human' | 'ai-assisted' | 'ai-generated' | 'none';
    postProduction: 'human' | 'ai-assisted' | 'ai-generated' | 'none';
  };
  ingredients: Array<{
    id: string;
    title: string;
    role: 'vocals' | 'instrumentation' | 'composition' | 'postProduction';
    kind: string;
    origin: 'human' | 'composite' | 'ai';
    digitalSourceType: string;
    blobHash?: string | null;
    format?: string;
    watermarkCode?: number | null;
    model?: string | null;
  }>;
  softBinding: { algorithm: string; boundStemCount: number } | null;
  verified?: boolean;
  c2paManifestId?: string;
}

const ATOMICS_PER_CREDIT = 10_000n;
const DRUM_PIECE_TO_MIDI: Readonly<Record<string, number>> = {
  kick: 36,
  bd: 36,
  snare: 38,
  sd: 38,
  hihat: 42,
  'hi-hat': 42,
  hat: 42,
  hh: 42,
  toms: 45,
  tom: 45,
  cymbals: 49,
  cymbal: 49,
  crash: 49,
  ride: 51,
};

const DRUM_KIT_VOICE_NAMES = ['KICK', 'SNARE', 'HI-HAT', 'TOMS', 'CYMBALS'] as const;

function midiToPitchName(midi: number): string {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  const pc = ((clamped % 12) + 12) % 12;
  const oct = Math.floor(clamped / 12) - 1;
  return `${SHARP_NOTES[pc]}${oct}`;
}

export function normalizeMimoPasses(raw: unknown): 1 | 2 | 3 | undefined {
  const n = Number(raw);
  if (n === 1) return 1;
  if (n === 2) return 2;
  if (n === 3) return 3;
  return undefined;
}

export function buildVoiceSwapPayload(
  voiceParams: ResolvedVoiceParams,
  isVoiceSwap: boolean,
): Record<string, unknown> {
  return {
    voiceId: voiceParams.voiceId,
    voiceMode: voiceParams.voiceMode,
    voiceCoverStrength: voiceParams.resemblance,
    voiceBlend: voiceParams.blend,
    voicePitch: voiceParams.pitch,
    voiceHarmony: voiceParams.harmony,
    ...(isVoiceSwap
      ? {
          voiceSpace: voiceParams.space,
          vibratoRate: voiceParams.vibratoRate,
          vibratoDepth: voiceParams.vibratoDepth,
          fryCorrection: voiceParams.fryCorrection,
        }
      : {
          ...(voiceParams.vibratoRate > 0 ? { vibratoRate: voiceParams.vibratoRate } : {}),
          ...(voiceParams.vibratoDepth > 0 ? { vibratoDepth: voiceParams.vibratoDepth } : {}),
          fryCorrection: voiceParams.fryCorrection,
        }),
  };
}

export interface GuideEvent {
  pitch: number;
  startSec: number;
  endSec: number;
  velocity: number;
  channel: number;
  trackRole?: string;
}

export function encodeMidiGuideTrack(
  track: DAWTrack,
  bpm = 120,
): {
  midiEvents: GuideEvent[];
} | null {
  const safeBpm = Math.max(30, Math.min(300, Number.isFinite(bpm) ? bpm : 120));
  const stepsPerSec = (safeBpm / 60) * 4;
  const events: GuideEvent[] = [];
  const rawRole = String(track.name || track.instrumentKind || track.type || '').trim().slice(0, 64);
  const trackRole = rawRole.length > 0 ? rawRole : undefined;

  const pianoNotes =
    Array.isArray(track.midiNotes) && track.midiNotes.length > 0
      ? track.midiNotes
      : Array.isArray(track.pianoRollNotes) && track.pianoRollNotes.length > 0
        ? track.pianoRollNotes
        : [];

  for (const n of pianoNotes) {
    const pitch = Math.max(0, Math.min(127, Math.round(Number(n.midi))));
    const startSec = Number(Math.max(0, Number(n.startTime) / stepsPerSec).toFixed(3));
    const durationSec = Math.max(0.05, Number(n.duration || 0.25) / stepsPerSec);
    const rawEndSec = Number((startSec + durationSec).toFixed(3));
    const endSec = rawEndSec > startSec ? rawEndSec : Number((startSec + 0.05).toFixed(3));
    const rawVel = Number(n.velocity ?? 0.85);
    const velocity = Math.max(1, Math.min(127, Math.round(Math.max(0.01, Math.min(1, rawVel)) * 127)));
    if (!Number.isFinite(pitch) || !Number.isFinite(startSec) || !Number.isFinite(endSec)) continue;
    events.push({
      pitch,
      startSec,
      endSec,
      velocity,
      channel: 0,
      ...(trackRole ? { trackRole } : {}),
    });
  }

  if (events.length === 0 && Array.isArray(track.sequencerVoices)) {
    for (const voice of track.sequencerVoices) {
      if (voice.muted) continue;
      const key = String(voice.name || '').trim().toLowerCase();
      const pitch = DRUM_PIECE_TO_MIDI[key] ?? 36;
      voice.steps.forEach((active, stepIdx) => {
        if (!active) return;
        const rawVel = Number(voice.velocity?.[stepIdx] ?? 0.85);
        const velocity = Math.max(1, Math.min(127, Math.round(Math.max(0.01, Math.min(1, rawVel)) * 127)));
        const startSec = Number((stepIdx / stepsPerSec).toFixed(3));
        const rawEndSec = Number(((stepIdx + 1) / stepsPerSec).toFixed(3));
        const endSec = rawEndSec > startSec ? rawEndSec : Number((startSec + 0.05).toFixed(3));
        events.push({
          pitch,
          startSec,
          endSec,
          velocity,
          channel: 0,
          ...(trackRole ? { trackRole } : {}),
        });
      });
    }
  }

  if (events.length === 0) return null;
  events.sort((a, b) => a.startSec - b.startSec || a.pitch - b.pitch);
  return { midiEvents: events.slice(0, 2048) };
}

export function normalizeSectionsLayout(raw: unknown): SectionLayoutInput[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: SectionLayoutInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const label = String(rec.label ?? '').trim().slice(0, 64);
    const startBar = Number(rec.startBar);
    const endBar = Number(rec.endBar);
    if (!label || !Number.isFinite(startBar) || !Number.isFinite(endBar) || startBar < 0 || !(endBar > startBar)) {
      continue;
    }
    const chords = Array.isArray(rec.chords)
      ? rec.chords
          .map((c) => String(c ?? '').trim().slice(0, 32))
          .filter(Boolean)
          .slice(0, 64)
      : undefined;
    const activeTracks = Array.isArray(rec.activeTracks)
      ? rec.activeTracks
          .map((t) => String(t ?? '').trim().slice(0, 64))
          .filter(Boolean)
          .slice(0, 32)
      : undefined;
    const startSec = Number(rec.startSec);
    const endSec = Number(rec.endSec);
    out.push({
      label,
      startBar,
      endBar,
      ...(chords && chords.length > 0 ? { chords } : {}),
      ...(activeTracks && activeTracks.length > 0 ? { activeTracks } : {}),
      ...(Number.isFinite(startSec) && startSec >= 0 ? { startSec } : {}),
      ...(Number.isFinite(endSec) && endSec >= 0 ? { endSec } : {}),
    });
    if (out.length >= 64) break;
  }
  return out.length > 0 ? out : undefined;
}

export function hasSufficientCreditsForJob(
  availableAtomics: string | undefined,
  requiredCredits: number | null,
): boolean {
  if (requiredCredits === null || requiredCredits <= 0) return true;
  try {
    const avail = BigInt(availableAtomics || '0');
    const needed = BigInt(Math.ceil(requiredCredits)) * ATOMICS_PER_CREDIT;
    return avail >= needed;
  } catch (err) {
    console.warn('[jobs] Invalid credit atomics balance:', err);
    return true;
  }
}

export function buildIsolatePayload(
  songId: string,
  userAddress: string,
  options?: IsolateStemsOptions,
): Record<string, unknown> {
  const stemType = normalizeExtractStemTarget(options?.stemType);
  const mimoPasses = normalizeMimoPasses(options?.mimoPasses);
  return {
    songId,
    userAddress,
    stemType,
    ...(options?.separatorMode ? { separatorMode: options.separatorMode } : {}),
    ...(mimoPasses !== undefined ? { mimoPasses } : {}),
    ...(options?.srcAudioUrl ? { srcAudioUrl: options.srcAudioUrl } : {}),
  };
}

export function buildPhase6GenerativeFields(
  parameters: Record<string, unknown>,
  ctx?: {
    globalCaption?: string;
    lyrics?: string;
    legoContextTrackIds?: readonly string[];
    songScoreSections?: readonly { id: string; label: string; startSec: number; endSec: number }[];
    tracks?: readonly DAWTrack[];
    bpm?: number;
    timeSignature?: [number, number];
  },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  const rawSeed = parameters.seed;
  if (rawSeed !== undefined && rawSeed !== null && rawSeed !== '') {
    const seedNum = Number(rawSeed);
    if (Number.isFinite(seedNum) && seedNum >= 0 && seedNum <= Number.MAX_SAFE_INTEGER) {
      out.seed = Math.floor(seedNum);
    }
  }

  const batchRaw = Number(parameters.batchSize);
  if (Number.isFinite(batchRaw) && batchRaw >= 1) {
    out.batchSize = Math.max(1, Math.min(2, Math.round(batchRaw)));
  }

  const flowNMin = Number(parameters.flowEditNMin);
  const flowNMax = Number(parameters.flowEditNMax);
  const flowNAvg = Number(parameters.flowEditNAvg);
  const flowEnabled =
    parameters.flowEditMorph === true ||
    parameters.flowEditMorph === 1 ||
    parameters.flowEditMorph === 'true' ||
    (Number.isFinite(flowNMax) && flowNMax > 0);
  if (flowEnabled) {
    out.flowEditMorph = true;
    const srcCaption =
      typeof parameters.flowEditSourceCaption === 'string' && parameters.flowEditSourceCaption.trim()
        ? parameters.flowEditSourceCaption.trim()
        : ctx?.globalCaption?.trim() || undefined;
    const srcLyrics =
      typeof parameters.flowEditSourceLyrics === 'string' && parameters.flowEditSourceLyrics.trim()
        ? parameters.flowEditSourceLyrics.trim()
        : ctx?.lyrics?.trim() || undefined;
    if (srcCaption) out.flowEditSourceCaption = srcCaption;
    if (srcLyrics) out.flowEditSourceLyrics = srcLyrics;
    if (Number.isFinite(flowNMin) && flowNMin >= 0 && flowNMin <= 1) out.flowEditNMin = flowNMin;
    if (Number.isFinite(flowNMax) && flowNMax >= 0 && flowNMax <= 1) out.flowEditNMax = flowNMax;
    if (Number.isFinite(flowNAvg) && flowNAvg >= 1 && flowNAvg <= 16) out.flowEditNAvg = Math.round(flowNAvg);
  }

  const retakeVar = Number(parameters.retakeVariance);
  if (Number.isFinite(retakeVar) && retakeVar >= 0 && retakeVar <= 1) {
    out.retakeVariance = retakeVar;
  }

  if (typeof parameters.sourceRepaintLatents === 'string') {
    const rawLatents = parameters.sourceRepaintLatents.trim();
    if (rawLatents.startsWith('https://') || rawLatents.startsWith('http://')) {
      out.sourceRepaintLatents = rawLatents;
    }
  }

  if (typeof parameters.audioCodeString === 'string' && parameters.audioCodeString.trim()) {
    out.audioCodeString = parameters.audioCodeString.trim().slice(0, 65_536);
  } else if (typeof parameters.midiGuideTrackId === 'string' && parameters.midiGuideTrackId.trim() && ctx?.tracks?.length) {
    const guideTrack = ctx.tracks.find((t) => t.id === parameters.midiGuideTrackId);
    if (guideTrack) {
      const encoded = encodeMidiGuideTrack(guideTrack, ctx.bpm || 120);
      if (encoded) {
        out.midiEvents = encoded.midiEvents;
      }
    }
  }

  const useScoreSectionsFlag =
    parameters.useScoreSections === true ||
    parameters.useScoreSections === 1 ||
    parameters.useScoreSections === 'true' ||
    parameters.useScoreSections === '1';
  const explicitSections = normalizeSectionsLayout(parameters.sections);
  if (explicitSections) {
    out.sections = explicitSections;
  } else if (useScoreSectionsFlag && ctx?.songScoreSections?.length) {
    const barSec = secondsPerBar(ctx.bpm || 120, ctx.timeSignature ?? [4, 4]);
    const derived = normalizeSectionsLayout(
      ctx.songScoreSections.map((sec) => ({
        label: sec.label,
        startBar: Number((sec.startSec / barSec).toFixed(2)),
        endBar: Number(Math.max(sec.startSec / barSec + 0.25, sec.endSec / barSec).toFixed(2)),
        startSec: sec.startSec,
        endSec: sec.endSec,
      })),
    );
    if (derived) out.sections = derived;
  }

  const paramContextIds = Array.isArray(parameters.legoContextTrackIds)
    ? parameters.legoContextTrackIds.map((id) => String(id).trim()).filter(Boolean)
    : undefined;
  if (paramContextIds && paramContextIds.length > 0) {
    out.legoContextTrackIds = paramContextIds;
  } else if (ctx?.legoContextTrackIds && ctx.legoContextTrackIds.length > 0) {
    out.legoContextTrackIds = [...ctx.legoContextTrackIds];
  }

  return out;
}

export function extractMidiOnsetsFromResult(data: {
  midiOnsets?: unknown;
  stems?: Array<Record<string, unknown>>;
}): DrumMidiOnset[] {
  if (Array.isArray(data.midiOnsets) && data.midiOnsets.length > 0) {
    return data.midiOnsets as DrumMidiOnset[];
  }
  if (Array.isArray(data.stems)) {
    for (const stem of data.stems) {
      const prov = stem?.provenance as Record<string, unknown> | undefined;
      const params = prov?.parameters as Record<string, unknown> | undefined;
      if (Array.isArray(params?.midiOnsets) && params.midiOnsets.length > 0) {
        return params.midiOnsets as DrumMidiOnset[];
      }
    }
  }
  return [];
}

export function midiOnsetsToPianoRollNotes(
  onsets: readonly DrumMidiOnset[],
  bpm = 120,
): PianoRollNote[] {
  const safeBpm = Math.max(30, Math.min(300, Number.isFinite(bpm) ? bpm : 120));
  const stepsPerSec = (safeBpm / 60) * 4;
  const notes: PianoRollNote[] = [];

  onsets.forEach((onset, idx) => {
    const timeSec = Number(onset.time_sec ?? onset.timeSec);
    if (!Number.isFinite(timeSec) || timeSec < 0) return;
    const pieceKey = String(onset.piece ?? '').trim().toLowerCase();
    const rawMidi = Number(onset.midi_note ?? onset.midiNote);
    const midi = Number.isFinite(rawMidi) && rawMidi >= 0 && rawMidi <= 127
      ? Math.round(rawMidi)
      : (DRUM_PIECE_TO_MIDI[pieceKey] ?? 36);
    const rawVel = Number(onset.velocity);
    const velocity = Number.isFinite(rawVel)
      ? Math.max(0.1, Math.min(1, rawVel > 1 ? rawVel / 127 : rawVel))
      : 0.85;
    notes.push({
      id: `drum-onset-${idx + 1}-${midi}`,
      midi,
      pitch: midiToPitchName(midi),
      startTime: Number((timeSec * stepsPerSec).toFixed(3)),
      duration: 0.25,
      velocity: Number(velocity.toFixed(2)),
    });
  });

  notes.sort((a, b) => a.startTime - b.startTime || a.midi - b.midi);
  return notes;
}

export function midiOnsetsToSequencerVoices(
  onsets: readonly DrumMidiOnset[],
  bpm = 120,
): SequencerVoice[] {
  const safeBpm = Math.max(30, Math.min(300, Number.isFinite(bpm) ? bpm : 120));
  const stepsPerSec = (safeBpm / 60) * 4;
  let maxStep = 15;
  const mapped: Array<{ voiceIdx: number; stepIdx: number; vel: number }> = [];

  for (const onset of onsets) {
    const timeSec = Number(onset.time_sec ?? onset.timeSec);
    if (!Number.isFinite(timeSec) || timeSec < 0) continue;
    const piece = String(onset.piece ?? '').trim().toLowerCase();
    const midi = Number(onset.midi_note ?? onset.midiNote);
    let voiceIdx = 0;
    if (piece.includes('snare') || midi === 38 || midi === 40) voiceIdx = 1;
    else if (piece.includes('hat') || piece === 'hh' || midi === 42 || midi === 44 || midi === 46) voiceIdx = 2;
    else if (piece.includes('tom') || (midi >= 41 && midi <= 50 && midi !== 42 && midi !== 44 && midi !== 46 && midi !== 49)) voiceIdx = 3;
    else if (piece.includes('cym') || piece.includes('crash') || piece.includes('ride') || midi === 49 || midi === 51) voiceIdx = 4;

    const stepIdx = Math.max(0, Math.round(timeSec * stepsPerSec));
    if (stepIdx > maxStep) maxStep = stepIdx;
    const rawVel = Number(onset.velocity);
    const vel = Number.isFinite(rawVel)
      ? Math.max(0.1, Math.min(1, rawVel > 1 ? rawVel / 127 : rawVel))
      : 0.85;
    mapped.push({ voiceIdx, stepIdx, vel });
  }

  const totalSteps = Math.max(16, Math.ceil((maxStep + 1) / 16) * 16);
  const voices: SequencerVoice[] = DRUM_KIT_VOICE_NAMES.map((name) => ({
    name,
    steps: new Array<boolean>(totalSteps).fill(false),
    velocity: new Array<number>(totalSteps).fill(0.85),
    muted: false,
  }));

  for (const hit of mapped) {
    voices[hit.voiceIdx].steps[hit.stepIdx] = true;
    voices[hit.voiceIdx].velocity[hit.stepIdx] = Number(
      Math.max(voices[hit.voiceIdx].velocity[hit.stepIdx], hit.vel).toFixed(2),
    );
  }

  return voices;
}

/**
 * Automatically creates or updates a Drum MIDI track populated with returned `drum_kit` `midiOnsets`.
 */
export function syncDrumMidiTrackFromOnsets(
  onsets: readonly DrumMidiOnset[],
  bpm = 120,
): DAWTrack | null {
  if (!Array.isArray(onsets) || onsets.length === 0) return null;
  const notes = midiOnsetsToPianoRollNotes(onsets, bpm);
  if (notes.length === 0) return null;
  const voices = midiOnsetsToSequencerVoices(onsets, bpm);

  const store = useDawStore.getState();
  let target = store.tracks.find(
    (t) =>
      t.id === 'drum-kit-midi' ||
      (t.instrumentKind === 'drums' && t.name === 'Drum Kit MIDI'),
  );
  if (!target) {
    target = store.addInstrumentTrack('drums', 'Drum Kit MIDI');
  }

  const targetId = target.id;
  useDawStore.setState((state) => ({
    tracks: state.tracks.map((t) =>
      t.id === targetId
        ? {
            ...t,
            name: 'Drum Kit MIDI',
            mounted: true,
            muted: false,
            mixer: {
              volume: t.mixer?.volume ?? t.volume ?? 1,
              pan: t.mixer?.pan ?? t.pan ?? 0,
              muted: false,
              solo: t.mixer?.solo ?? t.solo ?? false,
            },
            midiNotes: notes,
            pianoRollNotes: notes,
            sequencerVoices: voices,
            drumPattern: voices,
          }
        : t,
    ),
  }));

  const updated = useDawStore.getState().tracks.find((t) => t.id === targetId) ?? null;
  if (updated) {
    dawEngine.scheduleTrack(updated);
  }
  return updated;
}

/**
 * Mounts all returned takes (`batchSize 1..2`) cleanly into swipe-compable `takeLanes` on the target track.
 */
export function mountBatchTakesIntoLanes(
  returnedTakes: readonly Take[],
  targetTrackId: string,
  duration: number,
  options?: { allowSingle?: boolean; preserveOriginalActive?: boolean },
): TakeLane[] {
  if (returnedTakes.length === 0 || (!options?.allowSingle && returnedTakes.length <= 1)) return [];
  const state = useDawStore.getState();
  const target = state.tracks.find((t) => t.id === targetTrackId);
  if (!target) return [];

  const preserveOriginalActive = Boolean(options?.preserveOriginalActive);
  const existingLanes = target.takeLanes ?? [];
  const nextLanes: TakeLane[] = [...existingLanes];
  const safeDur = Math.max(1, duration || state.duration || 60);
  const primaryRange = interval(returnedTakes[0], safeDur);

  // Preserve original clip as Lane 0 when converting a single-take track into take lanes
  if (nextLanes.length === 0 && target.originalUrl) {
    const origLaneId = `orig-${target.id}`;
    const origClipId = target.clips[0]?.id ?? `clip-orig-${target.id}`;
    const origSourceClips =
      target.clips.length > 0
        ? target.clips
            .filter((c) => !c.takeLaneId)
            .map((c) => ({ ...stripClipBuffer(c), takeLaneId: origLaneId, muted: false }))
        : [
            {
              id: origClipId,
              name: target.name || 'Original',
              url: target.originalUrl,
              startTime: 0,
              offset: 0,
              duration: safeDur,
              takeLaneId: origLaneId,
              muted: false,
            },
          ];
    const origCompRanges: Array<{ start: number; end: number }> = [];
    if (preserveOriginalActive) {
      origCompRanges.push({ start: 0, end: safeDur });
    } else {
      if (primaryRange.start > 0.01) {
        origCompRanges.push({ start: 0, end: primaryRange.start });
      }
      if (primaryRange.end < safeDur - 0.01) {
        origCompRanges.push({ start: primaryRange.end, end: safeDur });
      }
    }
    nextLanes.push({
      id: origLaneId,
      name: 'Original',
      clipIds: origSourceClips.map((c) => c.id),
      compRanges: origCompRanges,
      sourceUrl: target.originalUrl,
      sourceClips: origSourceClips,
    });
  }

  const existingTakeCount = nextLanes.filter((l) => l.id.startsWith('take-lane-')).length;
  returnedTakes.forEach((tk, idx) => {
    const laneId = `take-lane-${tk.id}`;
    if (nextLanes.some((l) => l.id === laneId)) return;
    const takeNum = existingTakeCount + idx + 1;
    const takeClips: DAWClip[] = buildTakeClips(tk, safeDur).map((c, cIdx) => ({
      ...c,
      id: `clip-${tk.id}-${cIdx}`,
      name: `Take ${takeNum}`,
      takeLaneId: laneId,
      muted: false,
    }));
    const range = interval(tk, safeDur);
    nextLanes.push({
      id: laneId,
      name: `Take ${takeNum}`,
      clipIds: takeClips.map((c) => c.id),
      compRanges: !preserveOriginalActive && idx === 0 ? [{ start: range.start, end: range.end }] : [],
      sourceUrl: tk.url,
      sourceClips: takeClips.map(({ buffer: _buf, ...rest }) => rest),
    });
  });

  if (preserveOriginalActive) {
    useDawStore.getState().pushHistory();
    useDawStore.setState((s) => ({
      tracks: s.tracks.map((t) =>
        t.id === targetTrackId
          ? {
              ...t,
              takeLanes: nextLanes,
            }
          : t,
      ),
    }));
    syncStoreToLoro('local:take-lanes', true);
    return nextLanes;
  }

  const nonLaneBase = nextLanes.some((l) => l.id === `orig-${target.id}`)
    ? []
    : target.clips.filter((c) => !c.takeLaneId);
  const { clips: compClips, lanes: finalLanes } = buildCompClipsFromLanes(nextLanes, nonLaneBase, 0.015);

  useDawStore.getState().pushHistory();
  useDawStore.setState((s) => ({
    tracks: s.tracks.map((t) =>
      t.id === targetTrackId
        ? {
            ...t,
            clips: compClips,
            takeLanes: finalLanes,
            takeLanesExpanded: true,
          }
        : t,
    ),
  }));
  syncStoreToLoro('local:take-lanes', true);

  return finalLanes;
}

/**
 * Exports a spatial audio scene (`POST /api/editing/export/iamf`).
 */
export async function requestIamfExport(
  songId: string,
  scene: IamfExportSceneInput = {},
  signal?: AbortSignal,
): Promise<IamfExportResponse> {
  const res = await api.fetch('/api/editing/export/iamf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songId, ...scene }),
    ...(signal ? { signal } : {}),
  });
  const data = (await res.json().catch((err) => {
    console.warn('[jobs] Failed to parse spatial export response JSON:', err);
    return {};
  })) as Partial<IamfExportResponse> & { error?: string };
  if (!res.ok || !data.url) {
    throw new Error(sanitizeUiError(data.error, 'Spatial Audio export failed'));
  }
  return data as IamfExportResponse;
}

/**
 * Fetches the Provenance Certificate disclosure for a song (`GET /api/editing/dag/:songId/disclosure`).
 */
export async function fetchProvenanceDisclosure(
  songId: string,
  format: 'json',
  options?: { branchId?: string; signal?: AbortSignal },
): Promise<ProvenanceDisclosure>;
export async function fetchProvenanceDisclosure(
  songId: string,
  format: 'xml',
  options?: { branchId?: string; signal?: AbortSignal },
): Promise<string>;
export async function fetchProvenanceDisclosure(
  songId: string,
  format?: ProvenanceDisclosureFormat,
  options?: { branchId?: string; signal?: AbortSignal },
): Promise<ProvenanceDisclosure | string>;
export async function fetchProvenanceDisclosure(
  songId: string,
  format: ProvenanceDisclosureFormat = 'json',
  options?: { branchId?: string; signal?: AbortSignal },
): Promise<ProvenanceDisclosure | string> {
  const params = new URLSearchParams({ format });
  if (options?.branchId?.trim()) {
    params.set('branchId', options.branchId.trim());
  }
  const res = await api.fetch(
    `/api/editing/dag/${encodeURIComponent(songId)}/disclosure?${params.toString()}`,
    {
      method: 'GET',
      ...(options?.signal ? { signal: options.signal } : {}),
    },
  );
  if (!res.ok) {
    const err = (await res.json().catch((parseErr) => {
      console.warn('[jobs] Failed to parse provenance error JSON:', parseErr);
      return {};
    })) as { error?: string };
    throw new Error(sanitizeUiError(err.error, 'Provenance certificate unavailable'));
  }
  if (format === 'xml') {
    return res.text();
  }
  return (await res.json()) as ProvenanceDisclosure;
}

export function resolveCaptureStemId(
  selectedTrackId: string,
  tracks: DAWTrack[],
  takes: Take[],
): string | undefined {
  const candidate = takes.find((take) => take.id === selectedTrackId);
  const resolvedId = candidate ? source(candidate, tracks) : selectedTrackId;
  if (!resolvedId || resolvedId === 'master' || resolvedId.startsWith('paste-')) {
    return undefined;
  }
  const track = tracks.find((t) => t.id === resolvedId);
  if (track && track.type !== 'stem') {
    return undefined;
  }
  return resolvedId;
}

export function filterEditingParameters(
  parameters: Record<string, unknown>,
  editingParameters: Options['editing']['parameters'] | undefined,
  task: Task,
): Record<string, unknown> {
  if (!editingParameters) return {};
  return Object.fromEntries(
    Object.entries(parameters).filter(
      ([key]) => !key.startsWith('voice') && editingParameters[key]?.tasks?.includes(task),
    ),
  );
}

export function extractTakeVoiceSwapMeta(take: Pick<Take, 'provenance'>): {
  isVoiceSwap: boolean;
  spacePreset: SpacePreset | null;
} {
  const prov = take.provenance as Record<string, unknown> | undefined;
  const params =
    prov?.parameters && typeof prov.parameters === 'object'
      ? (prov.parameters as Record<string, unknown>)
      : undefined;
  const resolved =
    params?.resolved && typeof params.resolved === 'object'
      ? (params.resolved as Record<string, unknown>)
      : undefined;

  const isVoiceSwap =
    resolved?.remixMode === 'voice' ||
    params?.remixMode === 'voice' ||
    prov?.remixMode === 'voice';

  const rawSpace = resolved?.space ?? params?.voiceSpace ?? prov?.voiceSpace;
  const spacePreset: SpacePreset | null =
    rawSpace === 'front' || rawSpace === 'wide' || rawSpace === 'close' ? rawSpace : null;

  return { isVoiceSwap, spacePreset };
}

export function validateVoiceSwapSelection(
  task: Task,
  remixMode: RemixMode,
  voiceParams: Pick<ReturnType<typeof resolveVoiceParams>, 'voiceId' | 'voiceMode'>,
): string | null {
  if (task !== 'remix' || remixMode !== 'voice') return null;
  if (!voiceParams.voiceId) return 'Select a voice profile first';
  if (voiceParams.voiceMode !== 'instant' && voiceParams.voiceMode !== 'trained') {
    return 'Select an instant or trained voice mode';
  }
  return null;
}

export function normalizeExtractStemTarget(stemType: string | undefined): string {
  const clean = (stemType ?? '').trim().toLowerCase();
  return clean || 'all';
}

export function resolveExtractSeparatorMode(
  parameters: Record<string, unknown>,
  editing?: Options['editing'],
): Phase6SeparatorMode {
  const raw = typeof parameters.separatorMode === 'string' ? parameters.separatorMode.trim().toLowerCase() : '';
  if (raw === '6stem' || raw === 'drum_kit' || raw === 'dereverb' || raw === 'debleed') {
    return raw;
  }
  const first = editing?.separatorModes?.[0]?.id?.trim().toLowerCase();
  if (first === '6stem' || first === 'drum_kit' || first === 'dereverb' || first === 'debleed') {
    return first;
  }
  return '6stem';
}

export function resolveJobModelQuality(
  task: Task,
  qualityTierRaw: unknown,
  selectedQuality: string,
  allowedModes?: readonly string[],
): string | undefined {
  const tier = typeof qualityTierRaw === 'string' ? qualityTierRaw.trim().toLowerCase() : '';
  const supportsFastModes = task === 'edit' || task === 'extend' || task === 'remix';
  const supportsMasterMode = supportsFastModes || task === 'extract';
  const tierMode =
    tier === 'fast'
      ? supportsFastModes
        ? 'turbo'
        : 'base'
      : tier === 'balanced'
        ? 'base'
        : tier === 'master'
          ? supportsMasterMode
            ? 'sft'
            : 'base'
          : undefined;
  const preferred = tierMode ?? selectedQuality;
  if (allowedModes && allowedModes.length > 0) {
    if (preferred && allowedModes.includes(preferred)) return preferred;
    if (selectedQuality && allowedModes.includes(selectedQuality)) return selectedQuality;
    return allowedModes[0];
  }
  return preferred || undefined;
}

export function collectReturnedTakes(data: { take?: Take; takes?: Take[] }): Take[] {
  const out: Take[] = [];
  const seen = new Set<string>();
  const add = (tk: Take | undefined) => {
    if (!tk || typeof tk.id !== 'string' || !tk.id || seen.has(tk.id)) return;
    seen.add(tk.id);
    out.push(tk);
  };
  add(data.take);
  if (Array.isArray(data.takes)) {
    for (const tk of data.takes) add(tk);
  }
  return out;
}

export function hasUnmergedLocalAudioEdits(
  st: Pick<DAWState, 'tracks' | 'sectionEdits' | 'duration'>,
  mountedOverlayIds: readonly string[],
): boolean {
  const master = st.tracks.find((t) => t.id === 'master');
  if (master && (master.clips.length > 0 || Boolean(master.originalUrl)) && isMasterClipsModified(master, st.duration)) {
    return true;
  }
  if (st.sectionEdits.some((e) => isSectionEditMixerModified(e))) {
    return true;
  }
  const overlaySet = new Set(mountedOverlayIds);
  for (const track of st.tracks) {
    if (track.id === 'master') continue;
    if (track.mounted === false || track.muted || track.mixer?.muted) continue;
    if (track.id.startsWith('paste-') && track.clips.length > 0) {
      return true;
    }
    if (overlaySet.has(track.id)) {
      const shifted = track.clips.some(
        (c) => typeof c.origin === 'number' && Math.abs(c.startTime - c.origin) > 0.02,
      );
      if (shifted) {
        return true;
      }
      continue;
    }
    if (
      (track.type === 'pianoroll' || track.type === 'sequencer' || track.type === 'strudel') &&
      isTrackSynthModified(track)
    ) {
      return true;
    }
    if (track.type === 'sample' && !track.activeTakeId && track.clips.length > 0) {
      return true;
    }
  }
  return false;
}

async function renderAndUploadLosslessFlac(
  songId: string,
  trackIds: string[],
  duration: number,
  filename: string,
  purpose?: 'check' | 'render',
  dry = true,
): Promise<string> {
  const renderedWav = await dawEngine.render(trackIds, duration, true, 0, { dry });
  const ab = await renderedWav.arrayBuffer();
  const parsed = parseWav(ab, { strict: false });
  if (!parsed || parsed.totalFrames <= 0) {
    throw new Error('Could not decode rendered track audio');
  }
  const chCount = Math.min(2, Math.max(1, parsed.channels));
  const channels: Float32Array[] = [];
  for (let c = 0; c < chCount; c++) {
    const arr = new Float32Array(parsed.totalFrames);
    for (let i = 0; i < parsed.totalFrames; i++) {
      arr[i] = parsed.readSample(i, c);
    }
    channels.push(arr);
  }
  const flac = await encodeFlacLossless(channels, parsed.sampleRate, 16);
  const upload = await uploadWav(songId, flac.blob, filename, purpose);
  const uploaded = await upload.json().catch((parseErr) => {
    console.warn('[jobs] Failed to parse FLAC upload response JSON:', parseErr);
    return null;
  });
  if (!upload.ok || !uploaded?.url) {
    throw new Error(sanitizeUiError(uploaded?.error, 'Could not save reference audio'));
  }
  return String(uploaded.url);
}

export interface LyricsOptions {
  song: Song;
  readAddress?: string | null;
  effectiveAddress?: string | null;
  addressRef?: MutableRefObject<string | null | undefined>;
  scopeRef: MutableRefObject<number>;
}

export function useLyrics({ song, readAddress, effectiveAddress, addressRef, scopeRef }: LyricsOptions) {
  const { refreshSession, refreshCredits } = useSession();
  const lyricsPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lyricsReqSeqRef = useRef(0);

  const stopLyricsPoll = useCallback(() => {
    if (lyricsPollTimerRef.current) {
      clearTimeout(lyricsPollTimerRef.current);
      lyricsPollTimerRef.current = null;
    }
  }, []);

  const resetLyrics = useCallback(() => {
    stopLyricsPoll();
    const store = useDawStore.getState();
    store.setLyrics('');
    store.setVocalLanguage('');
    store.setLyricsAlignment(null);
    store.setLyricsStatus({
      hasExistingLyrics: false,
      isTranscribingLyrics: false,
      isAligningLyrics: false,
    });
  }, [stopLyricsPoll]);

  const pollSongLyrics = useCallback(
    (targetSongId: string, attempt = 0) => {
      const addr = readAddress || song.creator || '';
      stopLyricsPoll();
      const scope = scopeRef.current;
      const seq = ++lyricsReqSeqRef.current;
      const vocalLanguage = useDawStore.getState().vocalLanguage;
      const lyricsAtStart = useDawStore.getState().lyrics ?? '';

      void (async () => {
        try {
          const data = await fetchEditorLyrics(targetSongId, {
            language: vocalLanguage || undefined,
            userAddress: addr || undefined,
          });
          if (
            seq !== lyricsReqSeqRef.current ||
            scope !== scopeRef.current ||
            useDawStore.getState().songId !== targetSongId
          ) {
            return;
          }
          const store = useDawStore.getState();
          const prevAlignment = store.lyricsAlignment;
          const prevLyrics = store.lyrics ?? '';
          if (
            typeof data.lyrics === 'string' &&
            data.lyrics.trim() &&
            data.lyrics.trim() !== '[Instrumental]'
          ) {
            if (shouldSyncPolledLyrics(prevLyrics, lyricsAtStart, data.lyrics, prevAlignment ?? null)) {
              store.setLyrics(data.lyrics);
            }
            store.setLyricsStatus({ hasExistingLyrics: true });
          }
          if (
            data.alignment &&
            Array.isArray(data.alignment.lines) &&
            data.alignment.lines.some((l) => typeof l?.start === 'number')
          ) {
            store.setLyricsAlignment(data.alignment);
          }
          if ((data.status === 'transcribing' || data.status === 'aligning') && attempt < 20) {
            store.setLyricsStatus({
              isTranscribingLyrics: data.status === 'transcribing',
              isAligningLyrics: data.status === 'aligning',
            });
            lyricsPollTimerRef.current = setTimeout(() => {
              pollSongLyrics(targetSongId, attempt + 1);
            }, 2500);
          } else {
            store.setLyricsStatus({
              isTranscribingLyrics: false,
              isAligningLyrics: false,
            });
          }
        } catch (err) {
          console.warn('[jobs] Failed to poll lyrics state:', err);
          if (seq === lyricsReqSeqRef.current) {
            useDawStore.getState().setLyricsStatus({
              isTranscribingLyrics: false,
              isAligningLyrics: false,
            });
          }
        }
      })();
    },
    [readAddress, song.creator, scopeRef, stopLyricsPoll],
  );

  const handleExtractLyrics = useCallback(async () => {
    const run = async (retry: boolean): Promise<void> => {
      const store = useDawStore.getState();
      if (store.isTranscribingLyrics || store.isAligningLyrics) return;
      const existingAddr = addressRef?.current || effectiveAddress || readAddress;
      if (
        !retry &&
        !(await openGate({
          steps: existingAddr ? ['terms'] : ['login', 'terms'],
          action: 'studio',
        }))
      ) {
        return;
      }
      const liveStoreState = useStore.getState();
      const addr =
        addressRef?.current ||
        effectiveAddress ||
        readAddress ||
        liveStoreState.userAddress ||
        liveStoreState.evmAddress ||
        liveStoreState.svmAddress;
      if (!addr) return;
      stopLyricsPoll();
      const seq = ++lyricsReqSeqRef.current;
      store.setLyricsStatus({ isTranscribingLyrics: true });
      const scope = scopeRef.current;

      try {
        const data = await syncEditorLyrics(song.id, {
          userAddress: addr,
          vocalLanguage: store.vocalLanguage || undefined,
          mode: 'extract',
        });
        if (seq !== lyricsReqSeqRef.current || scope !== scopeRef.current || useDawStore.getState().songId !== song.id) {
          return;
        }
        const nextStore = useDawStore.getState();
        if (data.alignment && Array.isArray(data.alignment.lines) && data.alignment.lines.length > 0) {
          nextStore.setLyricsAlignment(data.alignment);
        }
        if (typeof data.lyrics === 'string' && data.lyrics.trim()) {
          nextStore.setLyrics(data.lyrics);
          nextStore.setLyricsStatus({ hasExistingLyrics: data.lyrics.trim() !== '[Instrumental]' });
          toast.success('Lyrics extracted & synced to timeline');
        } else {
          toast.info('No vocals detected in this track');
        }
        void refreshSession();
        void refreshCredits();
      } catch (err: unknown) {
        if (err instanceof UnpaidError) {
          if (seq === lyricsReqSeqRef.current && scope === scopeRef.current) {
            useDawStore.getState().setLyricsStatus({ isTranscribingLyrics: false });
          }
          if (
            !retry &&
            (await openGate({
              steps: ['terms', 'funding'],
              action: 'studio',
              reason: 'Out of credits. Add credits to continue.',
              force: true,
            }))
          ) {
            return run(true);
          }
          return;
        }
        toast.error(sanitizeUiError(err, 'Could not extract lyrics'));
      } finally {
        if (seq === lyricsReqSeqRef.current && scope === scopeRef.current) {
          useDawStore.getState().setLyricsStatus({ isTranscribingLyrics: false });
        }
      }
    };
    return run(false);
  }, [addressRef, effectiveAddress, readAddress, song.id, scopeRef, stopLyricsPoll, refreshSession, refreshCredits]);

  const handleAlignLyrics = useCallback(
    async (customLyrics?: string) => {
      const run = async (retry: boolean): Promise<void> => {
        const store = useDawStore.getState();
        const textToAlign = (customLyrics ?? store.lyrics ?? '').trim();
        if (!textToAlign || textToAlign === '[Instrumental]') {
          toast.info('Add or extract lyrics first before syncing to timeline');
          return;
        }
        if (store.isAligningLyrics || store.isTranscribingLyrics) return;
        const existingAddr = addressRef?.current || effectiveAddress || readAddress;
        if (
          !retry &&
          !(await openGate({
            steps: existingAddr ? ['terms'] : ['login', 'terms'],
            action: 'studio',
          }))
        ) {
          return;
        }
        const liveStoreState = useStore.getState();
        const addr =
          addressRef?.current ||
          effectiveAddress ||
          readAddress ||
          liveStoreState.userAddress ||
          liveStoreState.evmAddress ||
          liveStoreState.svmAddress;
        if (!addr) return;
        stopLyricsPoll();
        const seq = ++lyricsReqSeqRef.current;
        store.setLyricsStatus({ isAligningLyrics: true });
        const scope = scopeRef.current;

        try {
          const data = await alignEditorLyrics(song.id, {
            userAddress: addr,
            vocalLanguage: store.vocalLanguage || undefined,
            lyrics: textToAlign,
          });
          if (
            seq !== lyricsReqSeqRef.current ||
            scope !== scopeRef.current ||
            useDawStore.getState().songId !== song.id
          ) {
            return;
          }
          const nextStore = useDawStore.getState();
          if (data.alignment && Array.isArray(data.alignment.lines) && data.alignment.lines.length > 0) {
            nextStore.setLyricsAlignment(data.alignment);
            nextStore.setLyrics(textToAlign);
            toast.success('Lyrics synced with timeline');
          } else {
            toast.info('Could not align lyrics to audio');
          }
          void refreshSession();
          void refreshCredits();
        } catch (err: unknown) {
          if (err instanceof UnpaidError) {
            if (seq === lyricsReqSeqRef.current && scope === scopeRef.current) {
              useDawStore.getState().setLyricsStatus({ isAligningLyrics: false });
            }
            if (
              !retry &&
              (await openGate({
                steps: ['terms', 'funding'],
                action: 'studio',
                reason: 'Out of credits. Add credits to continue.',
                force: true,
              }))
            ) {
              return run(true);
            }
            return;
          }
          toast.error(sanitizeUiError(err, 'Could not sync lyrics to timeline'));
        } finally {
          if (seq === lyricsReqSeqRef.current && scope === scopeRef.current) {
            useDawStore.getState().setLyricsStatus({ isAligningLyrics: false });
          }
        }
      };
      return run(false);
    },
    [addressRef, effectiveAddress, readAddress, song.id, scopeRef, stopLyricsPoll, refreshSession, refreshCredits],
  );

  return {
    pollSongLyrics,
    handleExtractLyrics,
    handleAlignLyrics,
    resetLyrics,
    stopLyricsPoll,
  };
}

export interface JobsOptions {
  song: Song;
  readAddress?: string | null;
  addressRef: MutableRefObject<string | null | undefined>;
  scopeRef: MutableRefObject<number>;
  pollTimersRef: MutableRefObject<Map<string, ReturnType<typeof setTimeout>>>;
  editing?: Options['editing'];
  task: Task;
  selectedQuality: string;
  prompt: string;
  parameters: Record<string, any>;
  stemType: string;
  remixStrength: number;
  remixMode: RemixMode;
  editMode: 'conservative' | 'balanced' | 'aggressive';
  editStrength: number;
  instrument: string;
  targetDuration: number;
  selectedTrackId: string;
  loadSongData: (opts?: { hydrateWip?: boolean; force?: boolean }) => Promise<void>;
  onClearTaskPrompt: (submittedTask: Task) => void;
}

export function useJobs({
  song,
  readAddress,
  addressRef,
  scopeRef,
  pollTimersRef,
  editing,
  task,
  selectedQuality,
  prompt,
  parameters,
  stemType,
  remixStrength,
  remixMode,
  editMode,
  editStrength,
  instrument,
  targetDuration,
  selectedTrackId,
  loadSongData,
  onClearTaskPrompt,
}: JobsOptions) {
  const { refreshSession, refreshCredits, activeRail, session, unifiedCreditsAtomics, creditsEnabled } = useSession();
  const operations = useDawStore((s) => s.operations);
  const activeOps = operations.filter(
    (op) => op.status === 'submitting' || op.status === 'pending' || op.status === 'processing',
  );
  const activeOpCount = activeOps.length;
  const isSeparating = activeOps.some((op) => Boolean(op.isolate));

  const [progress, setProgress] = useState<number | undefined>(undefined);
  const streamControllersRef = useRef<Map<string, AbortController>>(new Map());

  const abortAllStreams = useCallback(() => {
    for (const timer of pollTimersRef.current.values()) clearTimeout(timer);
    pollTimersRef.current.clear();
    for (const ctrl of streamControllersRef.current.values()) ctrl.abort();
    streamControllersRef.current.clear();
  }, [pollTimersRef]);

  const handleCancelJob = useCallback(
    async (taskId?: string) => {
      const currentOps = useDawStore
        .getState()
        .operations.filter(
          (op) => op.status === 'submitting' || op.status === 'pending' || op.status === 'processing',
        );
      const targets = taskId ? currentOps.filter((op) => op.id === taskId) : currentOps;
      if (targets.length === 0) return;

      const cancelIds = new Set(targets.map((op) => op.id));
      for (const id of cancelIds) {
        const timer = pollTimersRef.current.get(id);
        if (timer) {
          clearTimeout(timer);
          pollTimersRef.current.delete(id);
        }
        const ctrl = streamControllersRef.current.get(id);
        if (ctrl) {
          ctrl.abort();
          streamControllersRef.current.delete(id);
        }
      }

      useDawStore.setState((state) => ({
        operations: state.operations.filter((item) => !cancelIds.has(item.id)),
      }));
      setProgress(undefined);

      await Promise.allSettled(
        targets
          .filter((op) => op.status !== 'submitting')
          .map((op) => editingClient.cancel(op.id)),
      );
      toast.info(targets.length > 1 ? 'Cancelled active tasks' : 'Cancelled task');
    },
    [pollTimersRef],
  );

  const showResult = useCallback(
    async (data: { take?: Take; takes?: Take[]; stems?: any[]; midiOnsets?: DrumMidiOnset[] }) => {
      const store = useDawStore.getState();
      const returnedTakes = collectReturnedTakes(data);
      for (const tk of returnedTakes) {
        const outDur = Number(tk.provenance?.outputDuration);
        if (Number.isFinite(outDur) && outDur > useDawStore.getState().duration) {
          store.setDuration(outDur);
        }
        store.upsertTake(tk);
      }
      if (Array.isArray(data.stems) && data.stems.length > 0) {
        useDawStore.getState().syncStems(data.stems);
      }
      const midiOnsets = extractMidiOnsetsFromResult(data);
      const drumMidiTrack =
        midiOnsets.length > 0 ? syncDrumMidiTrackFromOnsets(midiOnsets, useDawStore.getState().bpm || 120) : null;

      const primaryTake = returnedTakes[0];
      if (primaryTake) {
        const extraSuffix = returnedTakes.length > 1 ? ` (${returnedTakes.length} takes)` : '';
        const { isVoiceSwap: isSwap, spacePreset } = extractTakeVoiceSwapMeta(primaryTake);
        const dur = useDawStore.getState().duration;
        if (isFullSongTake(primaryTake)) {
          useDawStore.getState().setSelectedTrackId('master');
          if (returnedTakes.length > 1) {
            mountBatchTakesIntoLanes(returnedTakes, 'master', dur, { preserveOriginalActive: true });
          }
          if (spacePreset) {
            const st = useDawStore.getState();
            const targetId = resolveVoiceTargetTrackId(st.tracks, 'master');
            st.updateTrackSpatial(targetId, SPACE_PRESET_COORDS[spacePreset]);
          }
          toast.success(
            (primaryTake.task === 'complete'
              ? 'Accompaniment ready'
              : isSwap
                ? 'Voice swap ready'
                : 'Remix ready') + extraSuffix,
          );
        } else if (isLayerTake(primaryTake)) {
          const layerStemType = layerTrackName(primaryTake);
          const laneTrack = useDawStore.getState().tracks.find((t) => t.stemType === layerStemType);
          const targetLaneId = laneTrack?.id ?? 'master';
          if (returnedTakes.length > 1) {
            mountBatchTakesIntoLanes(returnedTakes, targetLaneId, dur, { preserveOriginalActive: true });
          }
          useDawStore.getState().setSelectedTrackId(targetLaneId);
          useDawStore.getState().setSelection(interval(primaryTake, dur));
          toast.success(`Layer ready${extraSuffix}`);
        } else {
          const currentState = useDawStore.getState();
          const resolvedTargetId = source(primaryTake, currentState.tracks) || 'master';
          const targetTrack = currentState.tracks.find((t) => t.id === resolvedTargetId);
          if (targetTrack) {
            const mountedLanes = mountBatchTakesIntoLanes(returnedTakes, targetTrack.id, dur, {
              allowSingle: true,
              preserveOriginalActive: true,
            });
            const laneMap = new Map(mountedLanes.map((l) => [l.id, l]));
            for (const tk of returnedTakes) {
              const lane = laneMap.get(`take-lane-${tk.id}`);
              const preloadClips = lane?.sourceClips ?? [];
              for (const clip of preloadClips) {
                if (clip.url) {
                  void dawEngine
                    .loadClip(targetTrack.id, clip.id, clip.url, clip.startTime, clip.offset || 0, clip.duration)
                    .catch((loadErr) => {
                      console.warn('[jobs] Failed to preload repainted take clip:', loadErr);
                    });
                }
              }
            }
            useDawStore.getState().setSelectedTrackId(targetTrack.id);
          } else {
            const isAlreadyMounted = currentState.tracks.some(
              (t) => t.id === primaryTake.id && t.activeTakeId === primaryTake.id,
            );
            if (!isAlreadyMounted) {
              await currentState.toggleTake(primaryTake.id);
            }
            mountBatchTakesIntoLanes(returnedTakes, primaryTake.id, dur, {
              allowSingle: true,
              preserveOriginalActive: true,
            });
            useDawStore.getState().setSelectedTrackId(primaryTake.id);
          }
          useDawStore.getState().setSelection(interval(primaryTake, dur));
          toast.success(returnedTakes.length > 1 ? `${returnedTakes.length} takes ready` : 'Section ready');
        }
      } else if (drumMidiTrack) {
        toast.success('Drum Kit Split ready (MIDI hits synced)');
      } else {
        toast.success('Tracks ready');
      }
      void loadSongData({ hydrateWip: false, force: true });
    },
    [loadSongData],
  );

  const pollTask = useCallback(
    (job: { taskId: string; task: Task; stemId?: string }, address: string) => {
      const scope = scopeRef.current;
      const prevTimer = pollTimersRef.current.get(job.taskId);
      if (prevTimer) clearTimeout(prevTimer);
      pollTimersRef.current.delete(job.taskId);
      const prevCtrl = streamControllersRef.current.get(job.taskId);
      if (prevCtrl) prevCtrl.abort();

      const controller = new AbortController();
      streamControllersRef.current.set(job.taskId, controller);

      const query = new URLSearchParams({ songId: song.id, task: job.task, userAddress: address });
      if (job.stemId) query.set('stemId', job.stemId);

      void (async () => {
        let settled = false;
        try {
          await watch(
            `/api/editing/events/${encodeURIComponent(job.taskId)}?${query}`,
            controller.signal,
            async (data) => {
              if (scope !== scopeRef.current) return true;
              if (!data || !data.status) return false;
              if (data.status === 'error') {
                throw new Error(data.error || 'Audio processing failed');
              }
              if (typeof data.progress === 'number') {
                setProgress(data.progress);
              }
              useDawStore.setState((state) => ({
                operations: state.operations.map((item) =>
                  item.id === job.taskId
                    ? { ...item, status: data.status, progress: data.progress ?? item.progress }
                    : item,
                ),
              }));
              if (data.status === 'ready') {
                settled = true;
                streamControllersRef.current.delete(job.taskId);
                setProgress(100);
                await showResult(data);
                useDawStore.setState((state) => ({
                  operations: state.operations.filter((item) => item.id !== job.taskId),
                }));
                return true;
              }
              return false;
            },
            { userAddress: address },
          );
        } catch (error) {
          if (scope !== scopeRef.current || controller.signal.aborted) return;
          settled = true;
          streamControllersRef.current.delete(job.taskId);
          const message = sanitizeUiError(error, 'Failed to check audio status');
          useDawStore.setState((state) => ({
            operations: state.operations.filter((item) => item.id !== job.taskId),
          }));
          toast.error(message);
        } finally {
          if (streamControllersRef.current.get(job.taskId) === controller) {
            streamControllersRef.current.delete(job.taskId);
          }
          if (settled) {
            void refreshSession().catch((err) => {
              console.warn('[jobs] Failed to refresh session after job settle:', err);
            });
            void refreshCredits().catch((err) => {
              console.warn('[jobs] Failed to refresh credits after job settle:', err);
            });
          }
        }
      })();
    },
    [song.id, scopeRef, pollTimersRef, showResult, refreshSession, refreshCredits],
  );

  // Resume pending operations when song/address loads (never abort active streams on re-renders)
  const pollTaskRef = useRef(pollTask);
  pollTaskRef.current = pollTask;
  useEffect(() => {
    if (!readAddress) return;
    const pendingOps = useDawStore
      .getState()
      .operations.filter((operation) => ['pending', 'processing'].includes(operation.status));
    for (const pending of pendingOps) {
      pollTaskRef.current({ taskId: pending.id, task: pending.task as Task, stemId: pending.stemId }, readAddress);
    }
  }, [song.id, readAddress]);

  const handleIsolateStems = useCallback(
    async (isolateOpts?: IsolateStemsOptions) => {
      const run = async (retry: boolean): Promise<void> => {
        if (!retry && isSeparating) return;
        const wasLoggedIn = Boolean(addressRef.current);
        if (
          !retry &&
          !(await openGate({
            steps: wasLoggedIn ? ['terms', 'funding'] : ['login', 'terms', 'funding'],
            action: 'studio',
          }))
        ) {
          return;
        }
        const activeAddress = addressRef.current;
        if (!activeAddress) return;
        setProgress(undefined);
        const operation = crypto.randomUUID();
        const scope = scopeRef.current;
        useDawStore.setState((state) => ({
          operations: [...state.operations, { id: operation, task: 'extract', status: 'submitting', isolate: true }],
        }));

        try {
          const hasPhase6Opts = Boolean(
            isolateOpts?.separatorMode ||
              isolateOpts?.mimoPasses !== undefined ||
              isolateOpts?.srcAudioUrl,
          );
          const res = hasPhase6Opts
            ? await submitEdit(
                '/api/editing/isolate',
                buildIsolatePayload(song.id, activeAddress, isolateOpts),
                activeAddress,
              )
            : await isolateStems(song.id, activeAddress, normalizeExtractStemTarget(isolateOpts?.stemType));
          if (!res.ok) {
            if (res.status === 402) {
              useDawStore.setState((state) => ({
                operations: state.operations.filter((item) => item.id !== operation),
              }));
              if (
                !retry &&
                (await openGate({
                  steps: ['terms', 'funding'],
                  action: 'studio',
                  reason: 'Out of credits. Add credits to continue.',
                  force: true,
                }))
              ) {
                return run(true);
              }
              return;
            }
            const err = await res.json().catch((parseErr) => {
              console.warn('[jobs] Failed to parse stem separation error JSON:', parseErr);
              return {};
            });
            throw new Error(sanitizeUiError((err as { error?: string }).error, 'Failed to separate stems'));
          }
          const data = await res.json();
          if (scope !== scopeRef.current) return;

          useDawStore.setState((state) => ({
            operations: state.operations.map((item) =>
              item.id === operation ? { ...item, id: data.taskId ?? operation, status: data.status } : item,
            ),
          }));
          if (data.status === 'ready') {
            setProgress(100);
            if (Array.isArray(data.stems) && data.stems.length > 0) {
              useDawStore.getState().syncStems(data.stems);
            }
            const onsets = extractMidiOnsetsFromResult(data);
            const drumMidi =
              onsets.length > 0 ? syncDrumMidiTrackFromOnsets(onsets, useDawStore.getState().bpm || 120) : null;
            void loadSongData({ force: true });
            void refreshSession();
            void refreshCredits();
            useDawStore.setState((state) => ({
              operations: state.operations.filter((item) => item.id !== (data.taskId ?? operation)),
            }));
            toast.success(
              drumMidi
                ? 'Drum Kit Split ready (MIDI hits synced)'
                : isolateOpts?.separatorMode === '6stem'
                  ? '6-Stem Split ready'
                  : isolateOpts?.separatorMode === 'dereverb'
                    ? 'De-Reverb split ready'
                    : isolateOpts?.separatorMode === 'debleed'
                      ? 'De-Bleed split ready'
                      : 'Tracks separated',
            );
            return;
          }
          toast.success(
            isolateOpts?.separatorMode === 'drum_kit'
              ? 'Splitting drum kit...'
              : isolateOpts?.separatorMode === '6stem'
                ? 'Running 6-Stem Split...'
                : 'Separating tracks...',
          );
          if (data.taskId) {
            pollTask({ taskId: data.taskId, task: data.task, stemId: data.stemId }, activeAddress);
          }
        } catch (err: unknown) {
          if (scope !== scopeRef.current) return;
          useDawStore.setState((state) => ({
            operations: state.operations.filter((item) => item.id !== operation),
          }));
          toast.error(sanitizeUiError(err, 'Stem isolation failed'));
        }
      };
      return run(false);
    },
    [isSeparating, addressRef, scopeRef, song.id, loadSongData, pollTask, refreshSession, refreshCredits],
  );

  const handleApplyEdit = useCallback(
    async (retry = false): Promise<void> => {
      const wasLoggedIn = Boolean(addressRef.current);
      if (!(await openGate({ steps: wasLoggedIn ? ['terms', 'funding'] : ['login', 'terms', 'funding'] }))) {
        return;
      }
      const activeAddress = addressRef.current;
      if (!activeAddress) return;

      // Dynamic credit pre-check before uploading composite audio or dispatching multi-take batches
      const preCheckSelection = useDawStore.getState().selection;
      const preCheckHasSubRegion = Boolean(preCheckSelection && preCheckSelection.end > preCheckSelection.start);
      const requiredCredits = resolveEditCredits({
        task,
        options: editing,
        parameters,
        selectedQuality,
        stemType: normalizeExtractStemTarget(stemType),
        hasSubRegion: preCheckHasSubRegion,
        remixMode,
      });
      if (
        !retry &&
        creditsEnabled &&
        activeRail === 'credits' &&
        !session.active &&
        requiredCredits !== null &&
        !hasSufficientCreditsForJob(unifiedCreditsAtomics, requiredCredits)
      ) {
        const funded = await openGate({
          steps: ['terms', 'funding'],
          action: 'studio',
          reason: `Requires ${requiredCredits} credits`,
          force: true,
        });
        if (!funded) return;
        return handleApplyEdit(true);
      }

      setProgress(undefined);
      const submittedTask = task;
      const operation = crypto.randomUUID();
      const scope = scopeRef.current;
      useDawStore.setState((state) => ({
        operations: [...state.operations, { id: operation, task, status: 'submitting' }],
      }));

      try {
        const taskConfig = editing?.tasks.find((item) => item.id === task);
        const resolvedQuality = resolveJobModelQuality(
          task,
          parameters.qualityTier,
          selectedQuality,
          taskConfig?.modes,
        );

        if (!editing || (task !== 'extract' && !resolvedQuality)) {
          throw new Error('Music options are unavailable');
        }

        const st = useDawStore.getState();
        const { tracks, takes, duration, bpm, bpmSource, selection, legoContextTrackIds } = st;
        const lyrics = st.lyrics ?? '';
        const vocalLanguage = st.vocalLanguage;

        // Validate ALL inputs BEFORE any composite rendering or upload work
        const voiceParams = resolveVoiceParams(parameters);
        const isVoiceSwap = task === 'remix' && remixMode === 'voice';
        if (task === 'edit' && !selection) throw new Error('Select a section to edit');
        if (task === 'lego' && !instrument.trim()) throw new Error('Enter the instrument to add');
        if (task === 'lego' && !prompt.trim()) throw new Error('Describe the new part');
        if (task === 'complete' && !prompt.trim()) throw new Error('Describe the accompaniment');
        const swapError = validateVoiceSwapSelection(task, remixMode, voiceParams);
        if (swapError) {
          throw new Error(swapError);
        }
        if (task === 'remix' && !isVoiceSwap && !prompt.trim()) {
          throw new Error('Describe the remix style');
        }

        const baseTake = takes.find((t) => t.task === 'text2music') ?? takes.find((t) => t.is_active);
        const seenContext = new Set<string>();
        const globalCaption = [
          ...(Array.isArray(song.genres) ? song.genres : []),
          ...(Array.isArray(song.production) ? song.production : []),
          ...(Array.isArray(song.mood) ? song.mood : []),
          ...(Array.isArray(song.vocal) ? song.vocal : []),
          ...(Array.isArray(song.tags) ? song.tags : []),
          baseTake?.prompt || '',
        ]
          .map((s) => String(s ?? '').trim())
          .filter((s) => {
            const key = s.toLowerCase();
            if (!key || seenContext.has(key)) return false;
            seenContext.add(key);
            return true;
          })
          .join(', ');

        const activeBpm =
          bpmSource !== 'unknown' && bpm > 0
            ? bpm
            : typeof parameters.bpm === 'number'
              ? parameters.bpm
              : undefined;
        const activeKeyScale =
          typeof parameters.keyScale === 'string' && parameters.keyScale.trim()
            ? parameters.keyScale.trim()
            : undefined;
        const activeTimeSignature =
          typeof parameters.timeSignature === 'string' && parameters.timeSignature.trim()
            ? parameters.timeSignature.trim()
            : undefined;

        const resolvedStemId = (() => {
          if (task === 'extract') return undefined;
          const candidate = takes.find((take) => take.id === selectedTrackId);
          const id = candidate ? source(candidate, tracks) : selectedTrackId;
          if (!id) throw new Error('The source lane is unavailable');
          return id !== 'master' ? id : undefined;
        })();

        const selectedTake = takes.find((take) => take.id === selectedTrackId);
        const sourceRegion = selection && selectedTake ? sourceInterval(selectedTake, tracks, selection) : selection;
        const start = sourceRegion?.start;
        const end = sourceRegion?.end;
        const hasSubRegion = start !== undefined && end !== undefined && end > start;
        const isIsolate6Stem = task === 'extract' && parameters.isolateMode === '6stem';
        const normalizedExtractStem = task === 'extract' ? normalizeExtractStemTarget(stemType) : '';
        const isSeparable =
          task === 'extract' &&
          (isIsolate6Stem || isSeparableExtract({ hasSubRegion, stemType: normalizedExtractStem }));
        const omitTierAndBatch = isVoiceSwap || isSeparable;

        let endpoint = '/api/editing/edit';
        const attachVoice = taskSupportsVoice(task, instrument) && Boolean(voiceParams.voiceId);
        const phase6GenFields = buildPhase6GenerativeFields(parameters, {
          globalCaption,
          lyrics,
          legoContextTrackIds,
          songScoreSections: st.songScore?.sections,
          tracks,
          bpm: activeBpm ?? bpm,
          timeSignature: st.timeSignature,
        });
        if (omitTierAndBatch) {
          delete phase6GenFields.batchSize;
        }
        const mimoPasses = normalizeMimoPasses(parameters.mimoPasses);
        const effectiveExtractTier =
          task === 'extract' && !isSeparable
            ? parameters.qualityTier === 'master' || resolvedQuality === 'sft'
              ? 'master'
              : 'balanced'
            : typeof parameters.qualityTier === 'string' && parameters.qualityTier
              ? parameters.qualityTier
              : undefined;
        let payload: Record<string, any> = {
          songId: song.id,
          stemId: resolvedStemId,
          userAddress: activeAddress,
          ...(isSeparable ? {} : { modelQuality: resolvedQuality }),
          bpm: activeBpm,
          keyScale: activeKeyScale,
          timeSignature: activeTimeSignature,
          vocalLanguage: vocalLanguage || undefined,
          globalCaption: task === 'remix' || task === 'extract' ? undefined : globalCaption || undefined,
          ...(!omitTierAndBatch && effectiveExtractTier ? { qualityTier: effectiveExtractTier } : {}),
          ...(isIsolate6Stem
            ? { separatorMode: resolveExtractSeparatorMode(parameters, editing) }
            : {}),
          ...(isSeparable && mimoPasses !== undefined ? { mimoPasses } : {}),
          ...phase6GenFields,
          ...filterEditingParameters(parameters, editing.parameters, task),
          ...(attachVoice ? buildVoiceSwapPayload(voiceParams, isVoiceSwap) : {}),
        };
        if (omitTierAndBatch) {
          delete payload.qualityTier;
          delete payload.batchSize;
        }
        if (typeof payload.trackClasses === 'string') {
          payload.trackClasses = payload.trackClasses
            .split(',')
            .map((value: string) => value.trim())
            .filter(Boolean);
        }

        const mountedOverlayIds = tracks
          .filter(
            (t) =>
              t.id === t.activeTakeId &&
              !t.id.startsWith('paste-') &&
              !t.muted &&
              !t.mixer?.muted &&
              takes.some(
                (tk) =>
                  tk.id === t.id &&
                  !tk.provenance?.mergedInto &&
                  (!tk.stem_id || tk.provenance?.target === 'master'),
              ),
          )
          .map((t) => t.id);

        const localPasteIds = tracks
          .filter(
            (t) =>
              t.id.startsWith('paste-') &&
              t.mounted !== false &&
              !t.muted &&
              !t.mixer?.muted &&
              t.clips.length > 0,
          )
          .map((t) => t.id);

        const mountedOverlaySet = new Set(mountedOverlayIds);
        const localInstrumentIds = tracks
          .filter(
            (t) =>
              t.id !== 'master' &&
              !t.id.startsWith('paste-') &&
              !mountedOverlaySet.has(t.id) &&
              t.mounted !== false &&
              !t.muted &&
              !t.mixer?.muted &&
              ((t.type === 'pianoroll' || t.type === 'sequencer' || t.type === 'strudel')
                ? isTrackSynthModified(t)
                : t.type === 'sample' && !t.activeTakeId && t.clips.length > 0),
          )
          .map((t) => t.id);

        const localAudioDirty = hasUnmergedLocalAudioEdits(st, mountedOverlayIds);
        const needsComposite =
          mountedOverlayIds.length > 0 ||
          localPasteIds.length > 0 ||
          localInstrumentIds.length > 0 ||
          st.originals.length > 0 ||
          localAudioDirty;

        if (selectedTake && task !== 'lego' && task !== 'extract') {
          payload.sourceTakeId = selectedTake.id;
          payload.srcAudioUrl = selectedTake.url;
        } else if (!payload.stemId && task !== 'lego' && needsComposite) {
          if (!localAudioDirty) {
            const mutedRanges = mergeIntervals(st.originals);
            payload.composition = {
              ...(mountedOverlayIds.length > 0 ? { overlayTakeIds: mountedOverlayIds } : {}),
              ...(mutedRanges.length > 0 ? { mutedRanges } : {}),
            };
          } else {
            payload.srcAudioUrl = await renderAndUploadLosslessFlac(
              song.id,
              ['master', ...mountedOverlayIds, ...localPasteIds, ...localInstrumentIds],
              duration,
              'master-composite.flac',
            );
          }
        }

        if (task === 'edit') {
          endpoint = '/api/editing/edit';
          payload = {
            ...payload,
            prompt: prompt.trim() ? prompt.trim() : undefined,
            lyrics: lyrics.trim() ? lyrics : undefined,
            start,
            end,
            editMode,
            editStrength,
            editCrossfadeSec:
              typeof parameters.editCrossfadeSec === 'number' ? parameters.editCrossfadeSec : undefined,
          };
        } else if (task === 'lego') {
          const replacementOverlayIds = mountedOverlayIds.filter((id) => {
            const tk = takes.find((t) => t.id === id);
            return tk && tk.task !== 'lego';
          });
          const activeContextIds =
            Array.isArray(parameters.legoContextTrackIds) && parameters.legoContextTrackIds.length > 0
              ? parameters.legoContextTrackIds.map((id: unknown) => String(id).trim()).filter(Boolean)
              : legoContextTrackIds;
          const effectiveLegoIds = activeContextIds.includes('master')
            ? Array.from(new Set([...activeContextIds, ...replacementOverlayIds]))
            : activeContextIds;
          const useDefaultMaster =
            effectiveLegoIds.length === 1 && effectiveLegoIds[0] === 'master' && st.originals.length === 0;
          let legoSrcUrl: string | undefined;
          if (!useDefaultMaster) {
            legoSrcUrl = await renderAndUploadLosslessFlac(
              song.id,
              effectiveLegoIds,
              duration,
              'reference.flac',
            );
          }
          const isVocalInstrument = instrument.trim() === 'vocals' || instrument.trim() === 'backing_vocals';
          endpoint = '/api/editing/layer';
          payload = {
            ...payload,
            stemId: undefined,
            ...(legoSrcUrl ? { srcAudioUrl: legoSrcUrl } : {}),
            trackName: instrument.trim(),
            prompt: prompt.trim(),
            lyrics: isVocalInstrument ? (lyrics.trim() ? lyrics : undefined) : '[Instrumental]',
            vocalLanguage: vocalLanguage || undefined,
            globalCaption: globalCaption || undefined,
            start,
            end,
            audioDuration: duration,
            legoContextTrackIds: activeContextIds,
          };
        } else if (task === 'complete') {
          const defaultCompleteClasses = editing.completePresets?.[0]?.trackClasses;
          const sourceDuration = typeof song.duration === 'number' && song.duration > 0 ? song.duration : 0;
          const isExplicitlyExtended = Boolean(sourceDuration > 0 && duration > sourceDuration + 0.5);
          endpoint = '/api/editing/accompany';
          payload = {
            ...payload,
            prompt: prompt.trim(),
            lyrics: lyrics.trim() ? lyrics : undefined,
            ...(start !== undefined && end !== undefined && end > start ? { start, end } : {}),
            trackClasses:
              Array.isArray(payload.trackClasses) && payload.trackClasses.length > 0
                ? payload.trackClasses
                : defaultCompleteClasses,
            ...(isExplicitlyExtended ? { audioDuration: duration } : {}),
          };
        } else if (task === 'extend') {
          endpoint = '/api/editing/extend';
          payload = {
            ...payload,
            prompt: prompt.trim() ? prompt.trim() : undefined,
            lyrics: lyrics.trim() ? lyrics : undefined,
            start,
            end,
            audioDuration: targetDuration,
          };
        } else if (task === 'remix') {
          endpoint = '/api/editing/remix';
          payload = {
            ...payload,
            prompt: isVoiceSwap ? (prompt.trim() || undefined) : prompt.trim(),
            lyrics: lyrics.trim() ? lyrics : undefined,
            start,
            end,
            remixStrength,
            remixMode,
          };
        } else if (task === 'extract') {
          const normalizedStem = normalizedExtractStem || normalizeExtractStemTarget(stemType);
          const resolvedSeparatorMode = isIsolate6Stem
            ? resolveExtractSeparatorMode(parameters, editing)
            : undefined;
          endpoint = isIsolate6Stem ? '/api/editing/isolate' : '/api/editing/extract';
          payload = {
            ...payload,
            stemId: undefined,
            task: 'extract',
            trackName: normalizedStem,
            stemType: normalizedStem,
            ...(resolvedSeparatorMode ? { separatorMode: resolvedSeparatorMode } : {}),
            ...(isSeparable && mimoPasses !== undefined ? { mimoPasses } : {}),
            ...(hasSubRegion ? { start, end } : {}),
          };
          if (!isIsolate6Stem) {
            delete payload.separatorMode;
          }
          if (isSeparable) {
            delete payload.qualityTier;
            delete payload.batchSize;
            delete payload.modelQuality;
          }
        }

        const res = await submitEdit(endpoint, payload, activeAddress);
        if (!res.ok) {
          if (res.status === 402) {
            useDawStore.setState((state) => ({
              operations: state.operations.filter((item) => item.id !== operation),
            }));
            if (
              !retry &&
              (await openGate({
                steps: ['terms', 'funding'],
                action: 'studio',
                reason: 'Out of credits. Add credits to continue.',
                force: true,
              }))
            ) {
              return handleApplyEdit(true);
            }
            return;
          }
          const err = await res.json().catch((parseErr) => {
            console.warn('[jobs] Failed to parse edit submission error JSON:', parseErr);
            return {};
          });
          throw new Error(sanitizeUiError((err as { error?: string }).error, `Could not start ${taskLabel(task)}`));
        }

        const data = await res.json();
        if (scope !== scopeRef.current) return;
        onClearTaskPrompt(submittedTask);
        useDawStore.setState((state) => ({
          operations: state.operations.map((item) =>
            item.id === operation
              ? { ...item, id: data.taskId ?? operation, status: data.status, stemId: data.stemId }
              : item,
          ),
        }));
        if (data.status === 'ready') {
          setProgress(100);
          await showResult(data);
          void refreshSession();
          void refreshCredits();
          useDawStore.setState((state) => ({
            operations: state.operations.filter((item) => item.id !== (data.taskId ?? operation)),
          }));
          return;
        }
        toast.success(
          useDawStore.getState().operations.length > 1 ? `Queued ${taskLabel(task)}` : 'Processing audio...',
        );
        if (data.taskId) {
          pollTask({ taskId: data.taskId, task: data.task, stemId: data.stemId }, activeAddress);
        }
      } catch (err: unknown) {
        if (scope !== scopeRef.current) return;
        useDawStore.setState((state) => ({
          operations: state.operations.filter((item) => item.id !== operation),
        }));
        toast.error(sanitizeUiError(err, 'Failed to process audio'));
      }
    },
    [
      addressRef,
      scopeRef,
      editing,
      task,
      selectedQuality,
      prompt,
      parameters,
      stemType,
      remixStrength,
      remixMode,
      editMode,
      editStrength,
      instrument,
      targetDuration,
      selectedTrackId,
      song,
      activeRail,
      session.active,
      unifiedCreditsAtomics,
      creditsEnabled,
      onClearTaskPrompt,
      showResult,
      pollTask,
      refreshSession,
      refreshCredits,
    ],
  );

  return {
    activeOpCount,
    isSeparating,
    progress,
    setProgress,
    handleIsolateStems,
    handleApplyEdit,
    handleCancelJob,
    abortAllStreams,
  };
}

export function useOriginalityCheck(song: Song) {
  const queryClient = useQueryClient();
  const checkState = useCheck(song.id, true, song.creator);
  const [isCheckModalOpen, setIsCheckModalOpen] = useState(false);
  const [isRenderingCheckAudio, setIsRenderingCheckAudio] = useState(false);
  const prevSongUrlRef = useRef<string>(song.url);

  useEffect(() => {
    if (prevSongUrlRef.current && prevSongUrlRef.current !== song.url) {
      void queryClient.invalidateQueries({ queryKey: ['check', song.id] });
    }
    prevSongUrlRef.current = song.url;
  }, [song.id, song.url, queryClient]);

  const handleRunOriginalityCheck = useCallback(
    async (scope: Scope) => {
      const st = useDawStore.getState();
      const masterTrack = st.tracks.find((t) => t.id === 'master');
      const activeOverlayIds = st.tracks
        .filter((t) => {
          if (t.id === 'master') return false;
          if (t.mounted === false || t.muted || t.mixer?.muted) return false;
          const hasClips = t.clips.length > 0;
          const hasSynth =
            (t.type === 'pianoroll' && Boolean(t.pianoRollNotes?.length)) ||
            (t.type === 'sequencer' && Boolean(t.sequencerVoices?.some((v) => !v.muted && v.steps?.some(Boolean)))) ||
            (t.type === 'strudel' && Boolean(t.strudelCode?.trim()));
          return hasClips || hasSynth;
        })
        .map((t) => t.id);

      const hasUnmergedEdits =
        isMasterLocallyModified({
          tracks: st.tracks,
          sectionEdits: st.sectionEdits,
          duration: st.duration,
        }) ||
        activeOverlayIds.length > 0 ||
        st.originals.length > 0;

      if (!hasUnmergedEdits) {
        return checkState.run({ songId: song.id, scope });
      }

      const masterMuted = Boolean(masterTrack?.muted || masterTrack?.mixer?.muted);
      const renderIds = masterMuted ? activeOverlayIds : ['master', ...activeOverlayIds];
      if (renderIds.length === 0) {
        return checkState.run({ songId: song.id, scope });
      }

      const renderDuration = Math.max(
        st.duration || song.duration || 0,
        ...st.tracks
          .filter((t) => renderIds.includes(t.id))
          .flatMap((t) => t.clips.map((c) => c.startTime + c.duration)),
      );

      setIsRenderingCheckAudio(true);
      try {
        const compositeAudio = await dawEngine.render(renderIds, renderDuration, true);
        const upload = await uploadWav(song.id, compositeAudio, 'arrangement-check.wav', 'check');
        const uploaded = await upload.json().catch((parseErr) => {
          console.warn('[jobs] Failed to parse arrangement check upload JSON:', parseErr);
          return null;
        });
        if (!upload.ok || !uploaded?.url) {
          throw new Error(uploaded?.error || 'Could not upload rendered arrangement');
        }
        return await checkState.run({ songId: song.id, scope, sourceUrl: uploaded.url });
      } catch (err) {
        toast.error(sanitizeUiError(err, 'Could not prepare arrangement for check'));
        return null;
      } finally {
        setIsRenderingCheckAudio(false);
      }
    },
    [song.id, song.duration, checkState],
  );

  const handleSeekFromReport = useCallback(
    (start: number, end: number) => {
      const st = useDawStore.getState();
      const totalDur = Math.max(1, st.duration > 0 ? st.duration : song.duration || 60);
      const clampedStart = Math.max(0, Math.min(totalDur, start));
      const clampedEnd = Math.max(clampedStart + 0.1, Math.min(totalDur, end));
      dawEngine.seek(clampedStart);
      st.setPlayhead(clampedStart, true);
      st.setSelection({
        start: Number(clampedStart.toFixed(3)),
        end: Number(clampedEnd.toFixed(3)),
      });
    },
    [song.duration],
  );

  return {
    checkState,
    isCheckModalOpen,
    setIsCheckModalOpen,
    isRenderingCheckAudio,
    handleRunOriginalityCheck,
    handleSeekFromReport,
  };
}
