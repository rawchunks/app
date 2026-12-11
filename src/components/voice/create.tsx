import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useActiveAccount, useActiveWallet, useAdminWallet } from 'thirdweb/react';
import {
  AudioLines,
  Clock,
  Loader2,
  Mic,
  Music2,
  Pause,
  Play,
  ShieldAlert,
  ShieldCheck,
  Square,
  UploadCloud,
  User,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Modal } from '@/components/ui/modal';
import { Pager } from '@/components/ui/pager';
import { useIdentity } from '@/hooks/use-address';
import { useOptions } from '@/hooks/use-options';
import { usePager } from '@/hooks/use-pager';
import { useViewport } from '@/hooks/use-viewport';
import { useVoices } from '@/hooks/use-voices';
import { UnpaidError } from '@/lib/api/stream';
import {
  attestVoice,
  captureEditorVoice,
  sanitizeError,
  saveSongVoice,
  stageVoice,
  submitLiveChallenge,
  watchVerification,
  type CaptureResult,
} from '@/lib/api/voices';
import { encodeWav, resampleMono } from '@/lib/audio/decode';
import { dspHost } from '@/lib/daw/host';
import { getSmartAccountAdminWallet } from '@/lib/evm/wallet';
import { address as formatAddress, duration as formatDuration } from '@/lib/format';
import { openGate } from '@/lib/gate';
import type {
  Attestation,
  Challenge,
  Song,
  Verification,
  Voice,
} from '@/lib/schema';
import { resolveSigner } from '@/lib/terms';

export type OwnershipMode = 'self' | 'other';
export type CreateSource = 'record' | 'upload' | 'songs';
type WizardStep = 1 | 2 | 3;
type CheckStage = 'screening' | 'challenge' | 'attesting' | 'blocked' | 'expired';

export interface Capture {
  songId?: string;
  songTitle: string;
  trackId?: string;
  sourceTakeId?: string;
  srcAudioUrl?: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  file?: File;
  isOwnedGenerated: boolean;
}

interface StagedClip {
  id: string;
  file: File;
  name: string;
  size: number;
  durationSec: number | null;
  previewUrl: string;
}

export interface LosslessCaptureResult {
  wavBlob: Blob;
  durationSec: number;
  sampleRate: number;
}

export interface LosslessCaptureHandle {
  stop: () => Promise<LosslessCaptureResult | null>;
  cancel: () => void;
}

const LOSSLESS_CAPTURE_SAMPLE_RATE = 48000;
const METER_BAR_COUNT = 20;
const ALLOWED_AUDIO_EXTENSIONS = new Set([
  '.wav',
  '.mp3',
  '.flac',
  '.ogg',
  '.m4a',
  '.webm',
  '.aac',
]);

function isSupportedAudioFile(file: File): boolean {
  if (file.type.startsWith('audio/')) return true;
  const lower = file.name.trim().toLowerCase();
  const dot = lower.lastIndexOf('.');
  return dot >= 0 && ALLOWED_AUDIO_EXTENSIONS.has(lower.slice(dot));
}

export async function startLosslessVoiceCapture(options: {
  maxSeconds: number;
  targetSampleRate?: number;
  onElapsed?: (seconds: number) => void;
  onLevel?: (level: number) => void;
  onAutoStop?: (result: LosslessCaptureResult | null) => void;
}): Promise<LosslessCaptureHandle> {
  await dspHost.init();
  const connected = await dspHost.ensureMicInputConnected();
  if (!connected) {
    throw new Error('Microphone access denied');
  }

  const targetRate = options.targetSampleRate ?? LOSSLESS_CAPTURE_SAMPLE_RATE;
  const sourceRate = dspHost.sampleRate || LOSSLESS_CAPTURE_SAMPLE_RATE;
  const chunks: Float32Array[] = [];
  let totalFrames = 0;
  let stopped = false;
  let cancelled = false;
  const startedAt = Date.now();

  const unsubscribe = dspHost.subscribeCaptureChunks((left, right) => {
    if (stopped || cancelled) return;
    const len = left.length;
    if (len === 0) return;
    const mono = new Float32Array(len);
    let sumSq = 0;
    const hasRight = right.length === len;
    for (let i = 0; i < len; i++) {
      const sample = hasRight ? (left[i] + right[i]) * 0.5 : left[i];
      mono[i] = sample;
      sumSq += sample * sample;
    }
    chunks.push(mono);
    totalFrames += len;
    const rms = Math.sqrt(sumSq / len);
    options.onLevel?.(Math.min(1, rms * 4.5));
  });

  dspHost.setCaptureActive(true);

  const finalize = (): LosslessCaptureResult | null => {
    if (cancelled || totalFrames === 0) return null;
    let monoPcm: Float32Array;
    if (sourceRate === targetRate) {
      monoPcm = new Float32Array(totalFrames);
      let offset = 0;
      for (const c of chunks) {
        monoPcm.set(c, offset);
        offset += c.length;
      }
    } else {
      monoPcm = resampleMono(chunks, sourceRate, targetRate);
    }
    if (monoPcm.length === 0) return null;
    const wavBytes = encodeWav([monoPcm], targetRate, 16, { dither: false });
    const wavBlob = new Blob([wavBytes.buffer as ArrayBuffer], { type: 'audio/wav' });
    return {
      wavBlob,
      durationSec: monoPcm.length / targetRate,
      sampleRate: targetRate,
    };
  };

  let timerId: number | null = null;
  const cleanup = () => {
    if (timerId !== null) {
      window.clearInterval(timerId);
      timerId = null;
    }
    unsubscribe();
    dspHost.setCaptureActive(false);
  };

  timerId = window.setInterval(() => {
    const elapsed = (Date.now() - startedAt) / 1000;
    options.onElapsed?.(elapsed);
    if (elapsed >= options.maxSeconds && !stopped) {
      stopped = true;
      cleanup();
      options.onAutoStop?.(finalize());
    }
  }, 150);

  return {
    stop: async () => {
      if (stopped) return null;
      stopped = true;
      cleanup();
      return finalize();
    },
    cancel: () => {
      if (stopped) return;
      stopped = true;
      cancelled = true;
      cleanup();
    },
  };
}

export function defaultVoiceName(filename: string): string {
  const trimmed = filename.trim();
  if (!trimmed) return 'Custom voice';
  const dot = trimmed.lastIndexOf('.');
  const base = dot > 0 ? trimmed.slice(0, dot).trim() : trimmed;
  return base || 'Custom voice';
}

export function formatCountdown(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'EXPIRED';
  const whole = Math.ceil(seconds);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function timerTone(seconds: number): '' | 'is-warn' | 'is-expired' {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'is-expired';
  if (seconds <= 15) return 'is-warn';
  return '';
}

export function canStartVerification(
  mode: OwnershipMode | null,
  biometricConsent: boolean,
): boolean {
  if (mode === 'self') return biometricConsent;
  if (mode === 'other') return true;
  return false;
}

export function canSubmitLive(
  clip: Pick<LosslessCaptureResult, 'wavBlob'> | null,
  isRecording: boolean,
  isSubmitting: boolean,
  secondsLeft: number,
): boolean {
  return Boolean(clip && !isRecording && !isSubmitting && secondsLeft > 0);
}

export function canSignAttestation(
  agreed: boolean,
  hasSigner: boolean,
  isSigning: boolean,
): boolean {
  return Boolean(agreed && hasSigner && !isSigning);
}

export type OwnedCaptureTransition =
  | { action: 'promote'; voice: Voice }
  | { action: 'challenge'; verification: Verification; challenge: Challenge }
  | { action: 'attesting'; verification: Verification; attestation: Attestation }
  | { action: 'fallback-verify'; verification?: Verification };

export function resolveOwnedCaptureTransition(res: CaptureResult): OwnedCaptureTransition {
  if (!res.requiresVerification && res.voice) {
    return { action: 'promote', voice: res.voice };
  }
  if (res.requiresVerification && res.verification) {
    if (res.challenge) {
      return { action: 'challenge', verification: res.verification, challenge: res.challenge };
    }
    if (res.attestation) {
      return {
        action: 'attesting',
        verification: res.verification,
        attestation: res.attestation,
      };
    }
    return { action: 'fallback-verify', verification: res.verification };
  }
  return { action: 'fallback-verify' };
}