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
import { useOptions, type Options, type VoiceOptions } from '@/hooks/use-options';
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
  trackName?: string;
  sourceTakeId?: string;
  srcAudioUrl?: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  file?: File;
  isOwnedGenerated: boolean;
}

export function isVocalStemCapture(
  capture: Pick<Capture, 'trackId' | 'trackName'> | null | undefined,
): boolean {
  if (!capture?.trackId || !capture.trackName) return false;
  const normalized = capture.trackName.trim().toLowerCase();
  return normalized === 'vocals' || normalized === 'lead';
}

export function resolveCaptureCredits(
  capture: Pick<Capture, 'trackId' | 'trackName' | 'isOwnedGenerated'> | null | undefined,
  effectiveOwnedBypass: boolean,
  voicePolicy?: VoiceOptions,
  editingVoice?: Options['editing']['voice'],
): number | null {
  const baseCredits = voicePolicy?.instant?.credits ?? editingVoice?.captureCredits ?? null;
  if (!capture || !effectiveOwnedBypass) return baseCredits;
  if (isVocalStemCapture(capture)) return baseCredits;
  return voicePolicy?.instant?.isolateCredits ?? editingVoice?.captureIsolateCredits ?? null;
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

export function formatAttemptMessage(
  band: 'borderline' | 'fail',
  error?: string | null,
  remainingAttempts?: number,
): string {
  const clean = error ? sanitizeError(error, '') : '';
  const suffix =
    typeof remainingAttempts === 'number' && remainingAttempts > 0
      ? ` ${remainingAttempts} ${remainingAttempts === 1 ? 'try' : 'tries'} left.`
      : '';
  if (band === 'borderline') {
    const base =
      clean || "Pitch didn't match. Sing or hum one steady note in your sample's range.";
    return suffix && !base.includes('left') ? `${base}${suffix}` : base;
  }
  const base = clean || "Voice didn't match.";
  return suffix && !base.includes('left') ? `${base}${suffix}` : base;
}

function secondsUntil(iso?: string | null, fallbackSec?: number): number {
  if (iso) {
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) {
      return Math.max(0, Math.ceil((ms - Date.now()) / 1000));
    }
  }
  return typeof fallbackSec === 'number' && fallbackSec > 0 ? Math.ceil(fallbackSec) : 0;
}

function formatTenths(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00.0';
  const mins = Math.floor(seconds / 60);
  const rem = seconds - mins * 60;
  return `${mins}:${rem.toFixed(1).padStart(4, '0')}`;
}

function probeFileDuration(url: string, onDuration: (sec: number) => void): void {
  if (typeof Audio === 'undefined') return;
  const probe = new Audio();
  probe.preload = 'metadata';
  probe.onloadedmetadata = () => {
    if (Number.isFinite(probe.duration) && probe.duration > 0) {
      onDuration(Math.round(probe.duration));
    }
    probe.src = '';
  };
  probe.onerror = () => {
    probe.src = '';
  };
  probe.src = url;
}

const MeterBars: React.FC<{ level: number; active: boolean }> = ({ level, active }) => {
  const lit = active ? Math.max(1, Math.round(Math.min(1, level) * METER_BAR_COUNT)) : 0;
  return (
    <div className="voice-meter-bars" aria-hidden="true">
      {Array.from({ length: METER_BAR_COUNT }, (_, idx) => {
        const ratio = (idx + 1) / METER_BAR_COUNT;
        const tone = ratio <= 0.45 ? 'tone-green' : ratio <= 0.75 ? 'tone-cyan' : 'tone-warn';
        const isLit = idx < lit;
        const h = isLit ? `${Math.round(35 + 65 * Math.sin(((idx + 1) / Math.max(1, lit)) * Math.PI * 0.75))}%` : '28%';
        return (
          <span
            key={idx}
            className={`voice-meter-bar ${isLit ? `is-lit ${tone}` : ''}`}
            style={{ height: h }}
          />
        );
      })}
    </div>
  );
};

export interface CreateProps {
  isOpen: boolean;
  onClose: () => void;
  initialSource?: CreateSource;
  capture?: Capture | null;
  songs?: Song[];
  readAddress?: string | null;
  refreshVoices?: () => Promise<void> | void;
  rememberVoice?: (voice: Voice) => Voice;
  onCreated?: (voice: Voice) => void;
}

export const Create: React.FC<CreateProps> = ({
  isOpen,
  onClose,
  initialSource = 'upload',
  capture = null,
  songs = [],
  readAddress: propReadAddress,
  refreshVoices: propRefreshVoices,
  rememberVoice: propRememberVoice,
  onCreated,
}) => {
  const { userAddress, readAddress: identityReadAddress } = useIdentity();
  const effectiveReadAddress = propReadAddress ?? identityReadAddress;
  const internalVoices = useVoices(propRememberVoice ? null : effectiveReadAddress);
  const refreshVoices = propRefreshVoices ?? internalVoices.refresh;
  const rememberVoice = propRememberVoice ?? internalVoices.remember;

  const options = useOptions();
  const voicePolicy = options.data?.voices;
  const voiceNameMax = options.data?.generation?.limits?.voiceNameMax ?? 80;
  const minSampleSec = voicePolicy?.instant?.minSec ?? voicePolicy?.minActiveSec ?? 10;
  const maxSampleSec = voicePolicy?.instant?.maxSec ?? 30;
  const maxClips = voicePolicy?.train?.maxClips ?? 10;
  const maxAttempts = voicePolicy?.maxAttempts ?? 3;

  const account = useActiveAccount();
  const activeWallet = useActiveWallet();
  const rawAdminWallet = useAdminWallet();
  const adminWallet = getSmartAccountAdminWallet(activeWallet, account, rawAdminWallet);
  const signer = useMemo(() => resolveSigner(account, adminWallet), [account, adminWallet]);

  const activeAddrRef = useRef<string | null>(userAddress ?? effectiveReadAddress);
  activeAddrRef.current = userAddress ?? effectiveReadAddress;

  const viewport = useViewport();
  const isNarrow = viewport.width <= 540;
  const isShort = viewport.height <= 640;

  const eligibleSourceSongs = useMemo(
    () =>
      songs.filter(
        (song) =>
          song.id &&
          song.voice_eligible !== false &&
          !song.is_remix &&
          !song.source &&
          song.origin === 'generated',
      ),
    [songs],
  );

  const [source, setSource] = useState<CreateSource>(initialSource);
  const [wizardStep, setWizardStep] = useState<WizardStep>(1);
  const [checkStage, setCheckStage] = useState<CheckStage>('screening');
  const [forceVerifyCapture, setForceVerifyCapture] = useState(false);

  const [voiceLabel, setVoiceLabel] = useState('');
  const [selectedSongId, setSelectedSongId] = useState<string>('');
  const [isSavingSongVoice, setIsSavingSongVoice] = useState(false);

  // Clips (upload / record)
  const [stagedClips, setStagedClips] = useState<StagedClip[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [playingClipId, setPlayingClipId] = useState<string | null>(null);
  const stagedAudioRef = useRef<HTMLAudioElement | null>(null);

  // Direct sample recording
  const [isRecordingSample, setIsRecordingSample] = useState(false);
  const [sampleRecordSec, setSampleRecordSec] = useState(0);
  const [sampleMicLevel, setSampleMicLevel] = useState(0);
  const sampleRecorderRef = useRef<LosslessCaptureHandle | null>(null);

  // DAW capture preview
  const [capturePreviewUrl, setCapturePreviewUrl] = useState<string | null>(null);
  const [isPlayingCapture, setIsPlayingCapture] = useState(false);
  const captureAudioRef = useRef<HTMLAudioElement | null>(null);

  // Rights & Verification state
  const [ownershipMode, setOwnershipMode] = useState<OwnershipMode | null>(null);
  const [biometricConsent, setBiometricConsent] = useState(false);
  const [verification, setVerification] = useState<Verification | null>(null);
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [attestation, setAttestation] = useState<Attestation | null>(null);
  const [blockError, setBlockError] = useState<string | null>(null);

  // Live check recording
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [attestSecondsLeft, setAttestSecondsLeft] = useState(0);
  const [isRecordingChallenge, setIsRecordingChallenge] = useState(false);
  const [recordingSec, setRecordingSec] = useState(0);
  const [micLevel, setMicLevel] = useState(0);
  const [recordedClip, setRecordedClip] = useState<LosslessCaptureResult | null>(null);
  const [clipPreviewUrl, setClipPreviewUrl] = useState<string | null>(null);
  const [isPlayingClip, setIsPlayingClip] = useState(false);
  const [isSubmittingLive, setIsSubmittingLive] = useState(false);
  const [challengeFeedback, setChallengeFeedback] = useState<{
    kind: 'warning' | 'error';
    text: string;
  } | null>(null);

  // Attestation signing
  const [attestAgreed, setAttestAgreed] = useState(false);
  const [isSigning, setIsSigning] = useState(false);
  const [signError, setSignError] = useState<string | null>(null);

  const streamAbortRef = useRef<AbortController | null>(null);
  const challengeRecorderRef = useRef<LosslessCaptureHandle | null>(null);
  const clipAudioRef = useRef<HTMLAudioElement | null>(null);
  const stagedClipsRef = useRef<StagedClip[]>([]);
  stagedClipsRef.current = stagedClips;
  const ownedCaptureLockRef = useRef(false);
  const verifyLockRef = useRef(false);
  const liveSubmitLockRef = useRef(false);
  const attestLockRef = useRef(false);
  const songVoiceLockRef = useRef(false);

  const isCaptureMode = Boolean(capture);
  const effectiveOwnedBypass = Boolean(capture?.isOwnedGenerated && !forceVerifyCapture);
  const isSingleStepBypass = (!isCaptureMode && source === 'songs') || effectiveOwnedBypass;
  const createCredits = resolveCaptureCredits(
    capture,
    effectiveOwnedBypass,
    voicePolicy,
    options.data?.editing?.voice,
  );

  const songsPager = usePager(
    eligibleSourceSongs,
    isShort ? 3 : 4,
    `${isOpen}:${source}`,
  );
  const attestationClauses = useMemo(
    () => (Array.isArray(attestation?.clauses) ? attestation.clauses : []),
    [attestation?.clauses],
  );
  const clausesPager = usePager(
    attestationClauses,
    3,
    `${isOpen}:${checkStage}:${attestationClauses.length}`,
  );

  // Audio & recorder cleanup helpers
  const stopStagedPreview = useCallback(() => {
    if (stagedAudioRef.current) {
      stagedAudioRef.current.pause();
      stagedAudioRef.current = null;
    }
    setPlayingClipId(null);
  }, []);

  const stopCapturePreview = useCallback(() => {
    if (captureAudioRef.current) {
      captureAudioRef.current.pause();
      captureAudioRef.current = null;
    }
    setIsPlayingCapture(false);
  }, []);

  const stopClipPreview = useCallback(() => {
    if (clipAudioRef.current) {
      clipAudioRef.current.pause();
      clipAudioRef.current = null;
    }
    setIsPlayingClip(false);
  }, []);

  const cancelChallengeRecording = useCallback(() => {
    if (challengeRecorderRef.current) {
      challengeRecorderRef.current.cancel();
      challengeRecorderRef.current = null;
    }
    setIsRecordingChallenge(false);
    setRecordingSec(0);
    setMicLevel(0);
  }, []);

  const cancelSampleRecording = useCallback(() => {
    if (sampleRecorderRef.current) {
      sampleRecorderRef.current.cancel();
      sampleRecorderRef.current = null;
    }
    setIsRecordingSample(false);
    setSampleRecordSec(0);
    setSampleMicLevel(0);
  }, []);

  const clearRecordedClip = useCallback(() => {
    stopClipPreview();
    setRecordedClip(null);
    setClipPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
  }, [stopClipPreview]);

  const abortStream = useCallback(() => {
    if (streamAbortRef.current) {
      streamAbortRef.current.abort();
      streamAbortRef.current = null;
    }
  }, []);

  const clearStagedClips = useCallback(() => {
    stopStagedPreview();
    for (const clip of stagedClipsRef.current) {
      URL.revokeObjectURL(clip.previewUrl);
    }
    setStagedClips([]);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [stopStagedPreview]);

  const resetCheckState = useCallback(() => {
    abortStream();
    cancelChallengeRecording();
    clearRecordedClip();
    setCheckStage('screening');
    setVerification(null);
    setChallenge(null);
    setAttestation(null);
    setBlockError(null);
    setChallengeFeedback(null);
    setIsSubmittingLive(false);
    setAttestAgreed(false);
    setIsSigning(false);
    setSignError(null);
  }, [abortStream, cancelChallengeRecording, clearRecordedClip]);

  const resetAll = useCallback(() => {
    resetCheckState();
    cancelSampleRecording();
    clearStagedClips();
    setSelectedSongId('');
    setVoiceLabel('');
    setOwnershipMode(null);
    setBiometricConsent(false);
    setForceVerifyCapture(false);
    setWizardStep(1);
  }, [cancelSampleRecording, clearStagedClips, resetCheckState]);

  // Initialize state when modal opens
  useEffect(() => {
    if (!isOpen) {
      stopStagedPreview();
      stopCapturePreview();
      stopClipPreview();
      cancelChallengeRecording();
      cancelSampleRecording();
      abortStream();
      return;
    }
    resetAll();
    if (capture) {
      setVoiceLabel(defaultVoiceName(capture.songTitle).slice(0, voiceNameMax));
      setWizardStep(capture.isOwnedGenerated ? 1 : 2);
      if (capture.file) {
        const url = URL.createObjectURL(capture.file);
        setCapturePreviewUrl((prev) => {
          if (prev && prev.startsWith('blob:')) URL.revokeObjectURL(prev);
          return url;
        });
      } else if (capture.srcAudioUrl) {
        setCapturePreviewUrl(capture.srcAudioUrl);
      }
    } else {
      setSource(initialSource);
    }
  }, [
    isOpen,
    capture,
    initialSource,
    voiceNameMax,
    resetAll,
    stopStagedPreview,
    stopCapturePreview,
    stopClipPreview,
    cancelChallengeRecording,
    cancelSampleRecording,
    abortStream,
  ]);

  useEffect(() => {
    return () => {
      abortStream();
      cancelChallengeRecording();
      cancelSampleRecording();
      if (stagedAudioRef.current) stagedAudioRef.current.pause();
      if (captureAudioRef.current) captureAudioRef.current.pause();
      if (clipAudioRef.current) clipAudioRef.current.pause();
      for (const clip of stagedClipsRef.current) {
        URL.revokeObjectURL(clip.previewUrl);
      }
    };
  }, [abortStream, cancelChallengeRecording, cancelSampleRecording]);

  useEffect(() => {
    return () => {
      if (clipPreviewUrl) URL.revokeObjectURL(clipPreviewUrl);
    };
  }, [clipPreviewUrl]);

  useEffect(() => {
    return () => {
      if (capturePreviewUrl && capturePreviewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(capturePreviewUrl);
      }
    };
  }, [capturePreviewUrl]);

  // Challenge countdown ticker
  useEffect(() => {
    if (wizardStep !== 3 || checkStage !== 'challenge' || !challenge) return;
    const sync = () => {
      const next = secondsUntil(challenge.expiresAt, voicePolicy?.challengeTtlSec);
      setSecondsLeft(next);
      if (next <= 0 && challengeRecorderRef.current) {
        cancelChallengeRecording();
      }
    };
    sync();
    const id = window.setInterval(sync, 500);
    return () => window.clearInterval(id);
  }, [wizardStep, checkStage, challenge, voicePolicy?.challengeTtlSec, cancelChallengeRecording]);

  // Attestation countdown ticker
  useEffect(() => {
    if (wizardStep !== 3 || checkStage !== 'attesting' || !attestation) return;
    const sync = () => {
      setAttestSecondsLeft(secondsUntil(attestation.expiresAt, 300));
    };
    sync();
    const id = window.setInterval(sync, 500);
    return () => window.clearInterval(id);
  }, [wizardStep, checkStage, attestation]);

  const addFiles = useCallback(
    (incoming: FileList | File[], replace = false) => {
      const files = Array.from(incoming).filter(isSupportedAudioFile);
      if (files.length === 0) {
        toast.error('Select a valid audio file');
        return;
      }
      if (replace) {
        resetCheckState();
        clearStagedClips();
      }
      const existingCount = replace ? 0 : stagedClipsRef.current.length;
      const room = Math.max(0, maxClips - existingCount);
      if (room === 0) {
        toast.error(`Maximum ${maxClips} clips per voice`);
        return;
      }
      const accepted = files.slice(0, room);
      const added: StagedClip[] = accepted.map((file, idx) => {
        const id = `clip-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`;
        const previewUrl = URL.createObjectURL(file);
        probeFileDuration(previewUrl, (sec) => {
          setStagedClips((prev) =>
            prev.map((c) => (c.id === id ? { ...c, durationSec: sec } : c)),
          );
        });
        return {
          id,
          file,
          name: file.name,
          size: file.size,
          durationSec: null,
          previewUrl,
        };
      });
      setStagedClips((prev) => (replace ? added : [...prev, ...added]));
      if (!voiceLabel.trim() || replace) {
        setVoiceLabel(defaultVoiceName(accepted[0].name).slice(0, voiceNameMax));
      }
    },
    [clearStagedClips, maxClips, resetCheckState, voiceLabel, voiceNameMax],
  );

  const removeStagedClip = useCallback(
    (clipId: string) => {
      const target = stagedClipsRef.current.find((c) => c.id === clipId);
      if (target) {
        if (playingClipId === clipId) stopStagedPreview();
        URL.revokeObjectURL(target.previewUrl);
      }
      setStagedClips((prev) => prev.filter((c) => c.id !== clipId));
    },
    [playingClipId, stopStagedPreview],
  );

  const handleStartSampleRecord = useCallback(async () => {
    if (isRecordingSample) return;
    stopStagedPreview();
    setSampleRecordSec(0);
    setSampleMicLevel(0);
    try {
      setIsRecordingSample(true);
      const rec = await startLosslessVoiceCapture({
        maxSeconds: maxSampleSec,
        targetSampleRate: LOSSLESS_CAPTURE_SAMPLE_RATE,
        onElapsed: (sec) => setSampleRecordSec(sec),
        onLevel: (lvl) => setSampleMicLevel(lvl),
        onAutoStop: (result) => {
          sampleRecorderRef.current = null;
          setIsRecordingSample(false);
          setSampleMicLevel(0);
          if (result) {
            const idx = stagedClipsRef.current.length + 1;
            const file = new File([result.wavBlob], `mic-take-${idx}.wav`, { type: 'audio/wav' });
            addFiles([file], false);
          }
        },
      });
      sampleRecorderRef.current = rec;
    } catch (err) {
      console.warn('[voice] Sample mic capture failed:', err);
      setIsRecordingSample(false);
      setSampleMicLevel(0);
      toast.error('Microphone access is required to record a voice sample');
    }
  }, [addFiles, isRecordingSample, maxSampleSec, stopStagedPreview]);

  const handleStopSampleRecord = useCallback(async () => {
    const rec = sampleRecorderRef.current;
    if (!rec) {
      setIsRecordingSample(false);
      setSampleMicLevel(0);
      return;
    }
    sampleRecorderRef.current = null;
    setIsRecordingSample(false);
    setSampleMicLevel(0);
    const result = await rec.stop();
    if (!result) {
      toast.error('Could not capture recording. Try again.');
      return;
    }
    const idx = stagedClipsRef.current.length + 1;
    const file = new File([result.wavBlob], `mic-take-${idx}.wav`, { type: 'audio/wav' });
    addFiles([file], false);
  }, [addFiles]);

  const togglePlayStaged = useCallback(
    (clip: StagedClip) => {
      if (playingClipId === clip.id && stagedAudioRef.current) {
        stopStagedPreview();
        return;
      }
      stopStagedPreview();
      stopCapturePreview();
      stopClipPreview();
      const el = new Audio(clip.previewUrl);
      stagedAudioRef.current = el;
      setPlayingClipId(clip.id);
      const finish = () => {
        if (stagedAudioRef.current === el) {
          stagedAudioRef.current = null;
          setPlayingClipId(null);
        }
      };
      el.onended = finish;
      el.onerror = finish;
      void el.play().catch(finish);
    },
    [playingClipId, stopCapturePreview, stopClipPreview, stopStagedPreview],
  );

  const togglePlayCapture = useCallback(() => {
    if (!capturePreviewUrl) return;
    if (isPlayingCapture && captureAudioRef.current) {
      stopCapturePreview();
      return;
    }
    stopStagedPreview();
    stopClipPreview();
    const el = new Audio(capturePreviewUrl);
    captureAudioRef.current = el;
    setIsPlayingCapture(true);
    const finish = () => {
      if (captureAudioRef.current === el) {
        captureAudioRef.current = null;
        setIsPlayingCapture(false);
      }
    };
    el.onended = finish;
    el.onerror = finish;
    void el.play().catch(finish);
  }, [capturePreviewUrl, isPlayingCapture, stopCapturePreview, stopClipPreview, stopStagedPreview]);

  const togglePlayRecordedClip = useCallback(() => {
    if (!clipPreviewUrl) return;
    if (isPlayingClip && clipAudioRef.current) {
      stopClipPreview();
      return;
    }
    stopStagedPreview();
    stopCapturePreview();
    const el = new Audio(clipPreviewUrl);
    clipAudioRef.current = el;
    setIsPlayingClip(true);
    const finish = () => {
      if (clipAudioRef.current === el) {
        clipAudioRef.current = null;
        setIsPlayingClip(false);
      }
    };
    el.onended = finish;
    el.onerror = finish;
    void el.play().catch(finish);
  }, [clipPreviewUrl, isPlayingClip, stopCapturePreview, stopClipPreview, stopStagedPreview]);

  const promoteVoice = useCallback(
    (voice: Voice) => {
      let saved = voice;
      try {
        saved = rememberVoice(voice);
      } catch (err) {
        console.warn('[voice] Local voice cache update skipped pending refresh:', err);
      }
      toast.success('Voice ready');
      void refreshVoices();
      onCreated?.(saved);
      resetAll();
      onClose();
    },
    [onClose, onCreated, refreshVoices, rememberVoice, resetAll],
  );

  // Owned song creation (single-step auto-bypass)
  const handleSaveFromSong = useCallback(
    async (retry = false) => {
      if (!selectedSongId || songVoiceLockRef.current) return;
      const target = eligibleSourceSongs.find((s) => s.id === selectedSongId);
      if (!target) return;
      songVoiceLockRef.current = true;
      let retrying = false;
      try {
        if (!activeAddrRef.current) {
          const ok = await openGate({ steps: ['login', 'terms'] });
          if (!ok) return;
        }
        const activeAddr = activeAddrRef.current;
        if (!activeAddr) return;
        setIsSavingSongVoice(true);
        const saved = await saveSongVoice({
          songId: target.id,
          creator: activeAddr,
          name: voiceLabel.trim() || defaultVoiceName(target.title).slice(0, voiceNameMax),
        });
        promoteVoice(saved.voice);
      } catch (err) {
        if (err instanceof UnpaidError && !retry) {
          setIsSavingSongVoice(false);
          const funded = await openGate({
            steps: ['terms', 'funding'],
            reason: 'Out of credits. Add credits to continue.',
          });
          if (funded) {
            retrying = true;
            songVoiceLockRef.current = false;
            void handleSaveFromSong(true);
          }
          return;
        }
        toast.error(sanitizeError(err, 'Could not save voice from song.'));
      } finally {
        if (!retrying) {
          songVoiceLockRef.current = false;
          setIsSavingSongVoice(false);
        }
      }
    },
    [eligibleSourceSongs, promoteVoice, selectedSongId, voiceLabel, voiceNameMax],
  );

  // Owned DAW region capture (single-step auto-bypass)
  const handleOwnedCapture = useCallback(
    async (retry = false) => {
      if (!capture || !capture.songId || ownedCaptureLockRef.current) return;
      ownedCaptureLockRef.current = true;
      let retrying = false;
      try {
        if (!activeAddrRef.current) {
          const ok = await openGate({ steps: ['login', 'terms'] });
          if (!ok) return;
        }
        const activeAddr = activeAddrRef.current;
        if (!activeAddr) return;
        setWizardStep(3);
        setCheckStage('screening');
        setBlockError(null);
        const res = await captureEditorVoice({
          songId: capture.songId,
          trackId: capture.trackId,
          sourceTakeId: capture.sourceTakeId,
          srcAudioUrl: capture.srcAudioUrl,
          startSec: capture.startSec,
          endSec: capture.endSec,
          name: voiceLabel.trim() || defaultVoiceName(capture.songTitle),
          mode: 'instant',
          userAddress: activeAddr,
        });
        const next = resolveOwnedCaptureTransition(res);
        if (next.action === 'promote') {
          promoteVoice(next.voice);
          return;
        }
        if (next.action === 'challenge') {
          setForceVerifyCapture(true);
          setOwnershipMode('self');
          setVerification(next.verification);
          setChallenge(next.challenge);
          setSecondsLeft(secondsUntil(next.challenge.expiresAt, voicePolicy?.challengeTtlSec));
          setWizardStep(3);
          setCheckStage('challenge');
          return;
        }
        if (next.action === 'attesting') {
          setForceVerifyCapture(true);
          setOwnershipMode('other');
          setVerification(next.verification);
          setAttestation(next.attestation);
          setWizardStep(3);
          setCheckStage('attesting');
          return;
        }
        if (next.verification) setVerification(next.verification);
        setForceVerifyCapture(true);
        setWizardStep(2);
        toast.info('Ownership verification is required for this audio region.');
      } catch (err) {
        if (err instanceof UnpaidError && !retry) {
          setWizardStep(1);
          const funded = await openGate({
            steps: ['terms', 'funding'],
            reason: 'Out of credits. Add credits to continue.',
          });
          if (funded) {
            retrying = true;
            ownedCaptureLockRef.current = false;
            void handleOwnedCapture(true);
          }
          return;
        }
        setBlockError(sanitizeError(err, 'Could not save voice from selection.'));
        setWizardStep(3);
        setCheckStage('blocked');
      } finally {
        if (!retrying) {
          ownedCaptureLockRef.current = false;
        }
      }
    },
    [capture, promoteVoice, voiceLabel, voicePolicy?.challengeTtlSec],
  );

  // Start KYC verification (Step 2 → Step 3)
  const startVerification = useCallback(
    async (ownMode: OwnershipMode, retry = false) => {
      if (verifyLockRef.current) return;
      const filesToStage = isCaptureMode
        ? capture?.file
          ? [capture.file]
          : []
        : stagedClips.map((c) => c.file);

      if (filesToStage.length === 0 && !(isCaptureMode && capture?.songId)) return;
      if (ownMode === 'self' && !biometricConsent) return;

      verifyLockRef.current = true;
      let retrying = false;
      if (!activeAddrRef.current) {
        const ok = await openGate({ steps: ['login', 'terms'] });
        if (!ok) {
          verifyLockRef.current = false;
          return;
        }
      }
      const activeAddr = activeAddrRef.current;
      if (!activeAddr) {
        verifyLockRef.current = false;
        return;
      }

      resetCheckState();
      stopStagedPreview();
      stopCapturePreview();
      setWizardStep(3);
      setCheckStage('screening');

      const controller = new AbortController();
      streamAbortRef.current = controller;

      const blockedDefault =
        ownMode === 'other'
          ? 'Matches a protected recording or public artist and cannot be cloned.'
          : 'Matches a protected recording and cannot be cloned.';

      const applyState = (
        nextVerif: Verification | null | undefined,
        nextChallenge?: Challenge | null,
        nextAttest?: Attestation | null,
        nextVoice?: Voice | null,
        rawError?: string | null,
      ): boolean => {
        if (nextVoice) {
          promoteVoice(nextVoice);
          return true;
        }
        if (nextVerif) setVerification(nextVerif);
        const resolvedChallenge = nextChallenge ?? nextVerif?.challenge ?? null;
        const resolvedAttest = nextAttest ?? nextVerif?.attestation ?? null;

        if (nextVerif?.stage === 'blocked' || rawError) {
          setBlockError(sanitizeError(rawError ?? nextVerif?.error, blockedDefault));
          setCheckStage('blocked');
          return true;
        }
        if (nextVerif?.stage === 'expired') {
          setBlockError('Verification expired. Request a new phrase or replace the file.');
          setCheckStage('expired');
          return true;
        }
        if (nextVerif?.stage === 'challenge' || resolvedChallenge) {
          if (resolvedChallenge) {
            setChallenge(resolvedChallenge);
            setSecondsLeft(
              secondsUntil(resolvedChallenge.expiresAt, voicePolicy?.challengeTtlSec),
            );
          }
          setCheckStage('challenge');
          return true;
        }
        if (nextVerif?.stage === 'attesting' || resolvedAttest) {
          if (resolvedAttest) setAttestation(resolvedAttest);
          setAttestAgreed(false);
          setSignError(null);
          setCheckStage('attesting');
          return true;
        }
        return false;
      };

      try {
        let stagedVerif: Verification | undefined;
        if (filesToStage.length > 0) {
          const staged = await stageVoice({
            file: filesToStage[0],
            files: filesToStage.map((file) => ({ file, filename: file.name })),
            name:
              voiceLabel.trim() ||
              defaultVoiceName(capture?.songTitle || filesToStage[0].name),
            mode: ownMode,
            biometricConsent: ownMode === 'self' ? true : undefined,
            userAddress: activeAddr,
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          if (
            applyState(
              staged.verification,
              staged.challenge,
              staged.attestation,
              null,
              staged.error,
            )
          ) {
            return;
          }
          stagedVerif = staged.verification;
        } else if (capture?.songId) {
          const captured = await captureEditorVoice({
            songId: capture.songId,
            trackId: capture.trackId,
            sourceTakeId: capture.sourceTakeId,
            srcAudioUrl: capture.srcAudioUrl,
            startSec: capture.startSec,
            endSec: capture.endSec,
            name: voiceLabel.trim() || defaultVoiceName(capture.songTitle),
            mode: 'instant',
            originMode: ownMode,
            biometricConsent: ownMode === 'self' ? true : undefined,
            userAddress: activeAddr,
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          if (!captured.requiresVerification) {
            if (captured.voice) {
              promoteVoice(captured.voice);
              return;
            }
          } else {
            if (
              applyState(
                captured.verification,
                captured.challenge,
                captured.attestation,
                null,
                captured.error,
              )
            ) {
              return;
            }
            stagedVerif = captured.verification;
          }
        }

        if (!stagedVerif) {
          setBlockError('Could not start voice verification.');
          setCheckStage('blocked');
          return;
        }

        await watchVerification(
          stagedVerif.id,
          controller.signal,
          (event) => {
            if (controller.signal.aborted) return true;
            if (event.type === 'complete' && event.voice) {
              promoteVoice(event.voice);
              return true;
            }
            if (event.type === 'blocked' || event.type === 'error') {
              setBlockError(
                sanitizeError(event.error ?? event.verification?.error, blockedDefault),
              );
              setCheckStage('blocked');
              return true;
            }
            return applyState(
              event.verification,
              event.challenge,
              event.attestation,
              event.voice,
              event.error,
            );
          },
          { userAddress: activeAddr },
        );
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof UnpaidError && !retry) {
          setWizardStep(2);
          const funded = await openGate({
            steps: ['terms', 'funding'],
            reason: 'Out of credits. Add credits to continue.',
          });
          if (funded) {
            retrying = true;
            verifyLockRef.current = false;
            void startVerification(ownMode, true);
          }
          return;
        }
        setBlockError(sanitizeError(err, 'Could not verify audio sample.'));
        setCheckStage('blocked');
      } finally {
        if (!retrying) verifyLockRef.current = false;
        if (streamAbortRef.current === controller) streamAbortRef.current = null;
      }
    },
    [
      biometricConsent,
      capture,
      isCaptureMode,
      promoteVoice,
      resetCheckState,
      stagedClips,
      stopCapturePreview,
      stopStagedPreview,
      voiceLabel,
      voicePolicy?.challengeTtlSec,
    ],
  );

  // Live check recording & submission
  const submitLiveBlob = useCallback(
    async (clip: LosslessCaptureResult, retry = false) => {
      if (!verification || liveSubmitLockRef.current || secondsLeft <= 0) return;
      liveSubmitLockRef.current = true;
      const activeAddr = activeAddrRef.current ?? undefined;
      setIsSubmittingLive(true);
      setChallengeFeedback(null);
      stopClipPreview();
      let retrying = false;

      try {
        const res = await submitLiveChallenge(verification.id, clip.wavBlob, {
          userAddress: activeAddr,
        });

        if (res.verification) setVerification(res.verification);
        if (res.voice) {
          promoteVoice(res.voice);
          return;
        }

        if (res.verification?.stage === 'expired') {
          clearRecordedClip();
          setBlockError('Challenge expired. Request a new phrase to continue.');
          setCheckStage('expired');
          return;
        }

        const remaining = res.remainingAttempts ?? res.verification?.remaining_attempts;

        if (res.band === 'borderline') {
          clearRecordedClip();
          if (res.challenge) {
            setChallenge(res.challenge);
            setSecondsLeft(secondsUntil(res.challenge.expiresAt, voicePolicy?.challengeTtlSec));
          }
          setChallengeFeedback({
            kind: 'warning',
            text: formatAttemptMessage('borderline', res.error, remaining),
          });
          return;
        }

        if (
          res.verification?.stage === 'blocked' ||
          (res.band === 'fail' && remaining === 0)
        ) {
          clearRecordedClip();
          setBlockError(
            sanitizeError(
              res.error ?? res.verification?.error,
              'Could not verify live voice. Upload a clean solo recording.',
            ),
          );
          setCheckStage('blocked');
          return;
        }

        if (res.band === 'fail') {
          clearRecordedClip();
          if (res.challenge) {
            setChallenge(res.challenge);
            setSecondsLeft(secondsUntil(res.challenge.expiresAt, voicePolicy?.challengeTtlSec));
          }
          setChallengeFeedback({
            kind: 'error',
            text: formatAttemptMessage('fail', res.error, remaining),
          });
          return;
        }

        setChallengeFeedback({
          kind: 'error',
          text: sanitizeError(res.error, 'Could not verify live recording. Try again.'),
        });
      } catch (err) {
        if (err instanceof UnpaidError && !retry) {
          const funded = await openGate({
            steps: ['terms', 'funding'],
            reason: 'Out of credits. Add credits to continue.',
          });
          if (funded) {
            retrying = true;
            liveSubmitLockRef.current = false;
            setIsSubmittingLive(false);
            void submitLiveBlob(clip, true);
          }
          return;
        }
        setChallengeFeedback({
          kind: 'error',
          text: sanitizeError(err, 'Could not verify live recording. Try again.'),
        });
      } finally {
        if (!retrying) {
          liveSubmitLockRef.current = false;
          setIsSubmittingLive(false);
        }
      }
    },
    [
      clearRecordedClip,
      promoteVoice,
      secondsLeft,
      stopClipPreview,
      verification,
      voicePolicy?.challengeTtlSec,
    ],
  );

  const handleStartChallengeRecord = useCallback(async () => {
    if (isRecordingChallenge || isSubmittingLive || secondsLeft <= 0) return;
    stopStagedPreview();
    stopCapturePreview();
    clearRecordedClip();
    setChallengeFeedback(null);
    setRecordingSec(0);
    setMicLevel(0);

    try {
      setIsRecordingChallenge(true);
      const maxSec = Math.max(8, Math.min(30, secondsLeft));
      const rec = await startLosslessVoiceCapture({
        maxSeconds: maxSec,
        targetSampleRate: LOSSLESS_CAPTURE_SAMPLE_RATE,
        onElapsed: (sec) => setRecordingSec(sec),
        onLevel: (lvl) => setMicLevel(lvl),
        onAutoStop: (result) => {
          challengeRecorderRef.current = null;
          setIsRecordingChallenge(false);
          setMicLevel(0);
          if (result) {
            setRecordedClip(result);
            setClipPreviewUrl(URL.createObjectURL(result.wavBlob));
          }
        },
      });
      challengeRecorderRef.current = rec;
    } catch (err) {
      console.warn('[voice] Live challenge mic capture failed:', err);
      setIsRecordingChallenge(false);
      setMicLevel(0);
      toast.error('Microphone access is required for live verification');
    }
  }, [
    clearRecordedClip,
    isRecordingChallenge,
    isSubmittingLive,
    secondsLeft,
    stopCapturePreview,
    stopStagedPreview,
  ]);

  const handleStopAndSaveLive = useCallback(async () => {
    const rec = challengeRecorderRef.current;
    if (!rec) {
      if (recordedClip) void submitLiveBlob(recordedClip);
      return;
    }
    challengeRecorderRef.current = null;
    setIsRecordingChallenge(false);
    setMicLevel(0);
    const result = await rec.stop();
    if (!result) {
      toast.error('Could not capture recording. Try again.');
      return;
    }
    setRecordedClip(result);
    setClipPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return URL.createObjectURL(result.wavBlob);
    });
    await submitLiveBlob(result);
  }, [recordedClip, submitLiveBlob]);

  const handleRetakeLive = useCallback(() => {
    cancelChallengeRecording();
    clearRecordedClip();
    setChallengeFeedback(null);
  }, [cancelChallengeRecording, clearRecordedClip]);

  // Wallet signature attestation (Someone I Know)
  const handleSignAttestation = useCallback(
    async (retry = false) => {
      if (!verification || !attestation || !signer || !attestAgreed || attestLockRef.current) return;
      attestLockRef.current = true;
      setIsSigning(true);
      setSignError(null);
      let retrying = false;
      try {
        const signature = await signer.signMessage({ message: attestation.message });
        const activeAddr = activeAddrRef.current ?? signer.address;
        const result = await attestVoice(verification.id, {
          address: signer.address,
          signature,
          message: attestation.message,
          userAddress: activeAddr,
        });
        promoteVoice(result.voice);
      } catch (err) {
        if (err instanceof UnpaidError && !retry) {
          const funded = await openGate({
            steps: ['terms', 'funding'],
            reason: 'Out of credits. Add credits to continue.',
          });
          if (funded) {
            retrying = true;
            attestLockRef.current = false;
            setIsSigning(false);
            void handleSignAttestation(true);
          }
          return;
        }
        setSignError(sanitizeError(err, 'Could not sign confirmation. Please try again.'));
      } finally {
        if (!retrying) {
          attestLockRef.current = false;
          setIsSigning(false);
        }
      }
    },
    [attestAgreed, attestation, promoteVoice, signer, verification],
  );

  const isBusy =
    (wizardStep === 3 && checkStage === 'screening') ||
    isRecordingChallenge ||
    isRecordingSample ||
    isSubmittingLive ||
    isSigning ||
    isSavingSongVoice;

  const attemptNum = useMemo(() => {
    const remaining = verification?.remaining_attempts;
    if (typeof remaining === 'number') {
      return Math.min(maxAttempts, Math.max(1, maxAttempts - remaining + 1));
    }
    return 1;
  }, [maxAttempts, verification?.remaining_attempts]);

  const goBackToStep = (targetStep: WizardStep) => {
    if (isBusy) return;
    if (targetStep < 3) resetCheckState();
    setWizardStep(targetStep);
  };

  const displayVoiceName =
    voiceLabel.trim() ||
    (capture ? defaultVoiceName(capture.songTitle) : '') ||
    (stagedClips[0] ? defaultVoiceName(stagedClips[0].name) : 'Your Voice');

  const canAdvanceFromStep1 = stagedClips.length > 0 && !isRecordingSample;
  const canAdvanceFromStep2 = canStartVerification(ownershipMode, biometricConsent);
  const canSubmitChallenge = canSubmitLive(
    recordedClip,
    isRecordingChallenge,
    isSubmittingLive,
    secondsLeft,
  );

  const stepItems: Array<{ num: WizardStep; full: string; short: string }> = [
    { num: 1, full: '1. SAMPLE', short: 'SAMPLE' },
    { num: 2, full: '2. RIGHTS', short: 'RIGHTS' },
    { num: 3, full: '3. CHECK', short: 'CHECK' },
  ];

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        if (!isBusy) onClose();
      }}
      title={isCaptureMode ? 'SAVE VOICE' : 'NEW VOICE'}
      headerMeta={
        createCredits !== null ? (
          <span className="voice-header-meta-inline">
            <Badge variant="primary">{createCredits} CR</Badge>
          </span>
        ) : undefined
      }
      size="md"
    >
      <div className="voice-upload-container">
        {/* 3-step indicator (omitted on single-step owned song auto-bypass) */}
        {!isSingleStepBypass && (
          <div className="voice-stepper" role="navigation" aria-label="Voice setup steps">
            {stepItems.map((item) => {
              const isDone = wizardStep > item.num;
              const isActive = wizardStep === item.num;
              const canJump = isDone && !isBusy && !(isCaptureMode && item.num === 1);
              return (
                <button
                  key={item.num}
                  type="button"
                  disabled={!canJump}
                  aria-current={isActive ? 'step' : undefined}
                  className={`voice-step-btn ${
                    isActive ? 'is-active' : isDone ? 'is-done' : ''
                  }`}
                  onClick={() => {
                    if (canJump) goBackToStep(item.num);
                  }}
                >
                  <span>
                    {isDone
                      ? `✓ ${isNarrow ? item.short : item.full}`
                      : isActive
                        ? `● ${isNarrow && item.num < 3 ? item.short : item.full}`
                        : isNarrow
                          ? item.short
                          : item.full}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* OWNED DAW CAPTURE — Single-step auto-bypass */}
        {isCaptureMode && effectiveOwnedBypass && wizardStep !== 3 && (
          <>
            <div className="voice-provenance-banner is-owned">
              <ShieldCheck size={14} aria-hidden="true" />
              <span>Owned Rawchunks songs verify automatically.</span>
            </div>

            <div className="voice-file-card">
              <div className="voice-file-info">
                <button
                  type="button"
                  className={`voice-picker-play ${isPlayingCapture ? 'playing' : ''}`}
                  disabled={!capturePreviewUrl}
                  aria-label={isPlayingCapture ? 'Pause capture preview' : 'Play capture preview'}
                  onClick={togglePlayCapture}
                >
                  {isPlayingCapture ? <Pause size={11} /> : <Play size={11} />}
                </button>
                <div className="voice-file-meta">
                  <span className="voice-file-name">{capture?.songTitle}</span>
                  <span className="voice-file-sub">
                    {formatDuration(Math.round(capture?.durationSec ?? 0))} selected · Ready immediately
                  </span>
                </div>
              </div>
            </div>

            <div className="cyber-input-wrap">
              <label className="cyber-input-label" htmlFor="voice-capture-name">
                VOICE NAME
              </label>
              <input
                id="voice-capture-name"
                type="text"
                className="cyber-input-field"
                value={voiceLabel}
                onChange={(e) => setVoiceLabel(e.target.value)}
                maxLength={voiceNameMax}
                placeholder="Name this voice..."
              />
            </div>

            <div className="voice-footer-bar">
              <Button variant="ghost" size="sm" onClick={onClose}>
                CANCEL
              </Button>
              <Button
                variant="primary"
                size="sm"
                className="btn-solid"
                onClick={() => void handleOwnedCapture()}
              >
                {createCredits !== null ? `SAVE VOICE · ${createCredits} CR` : 'SAVE VOICE'}
              </Button>
            </div>
          </>
        )}

        {/* STEP 1: SAMPLE (RECORD / UPLOAD / FROM SONGS) */}
        {!isCaptureMode && wizardStep === 1 && (
          <>
            <div className="picker-tabs" role="tablist" aria-label="Voice source">
              <button
                type="button"
                role="tab"
                aria-selected={source === 'record'}
                className={`picker-tab ${source === 'record' ? 'active' : ''}`}
                onClick={() => {
                  if (!isBusy) setSource('record');
                }}
              >
                <Mic size={13} />
                <span>RECORD</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={source === 'upload'}
                className={`picker-tab ${source === 'upload' ? 'active' : ''}`}
                onClick={() => {
                  if (!isBusy) setSource('upload');
                }}
              >
                <UploadCloud size={13} />
                <span>UPLOAD</span>
              </button>
              {eligibleSourceSongs.length > 0 && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={source === 'songs'}
                  className={`picker-tab ${source === 'songs' ? 'active' : ''}`}
                  onClick={() => {
                    if (!isBusy) setSource('songs');
                  }}
                >
                  <Music2 size={13} />
                  <span>FROM SONGS</span>
                </button>
              )}
            </div>

            <div className="cyber-input-wrap">
              <label className="cyber-input-label" htmlFor="voice-create-name">
                VOICE NAME
              </label>
              <input
                id="voice-create-name"
                type="text"
                className="cyber-input-field"
                value={voiceLabel}
                onChange={(e) => setVoiceLabel(e.target.value)}
                maxLength={voiceNameMax}
                placeholder="e.g., Nova Lead"
              />
            </div>

            {/* FROM SONGS — Single-step owned auto-bypass */}
            {source === 'songs' ? (
              <>
                <div className="voice-provenance-banner is-owned">
                  <ShieldCheck size={14} aria-hidden="true" />
                  <span>Owned Rawchunks songs verify automatically.</span>
                </div>

                <div className="picker-list">
                  {songsPager.items.map((song) => {
                    const isSel = selectedSongId === song.id;
                    return (
                      <button
                        key={song.id}
                        type="button"
                        className={`picker-card ${isSel ? 'active' : ''}`}
                        onClick={() => {
                          setSelectedSongId(song.id);
                          if (!voiceLabel.trim()) {
                            setVoiceLabel(defaultVoiceName(song.title).slice(0, voiceNameMax));
                          }
                        }}
                      >
                        <div className="picker-card-header">
                          <span className="picker-card-title-wrap">
                            <Music2 size={13} className="picker-card-icon" />
                            <span className="picker-card-name">{song.title}</span>
                          </span>
                          <div className="picker-card-badges">
                            {typeof song.duration === 'number' && song.duration > 0 && (
                              <span className="voice-file-eta">
                                {formatDuration(Math.round(song.duration))}
                              </span>
                            )}
                            {isSel && <span className="picker-card-check">✓</span>}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>

                {songsPager.totalPages > 1 && (
                  <Pager
                    page={songsPager.page}
                    totalPages={songsPager.totalPages}
                    onPageChange={songsPager.setPage}
                    label="songs"
                  />
                )}

                <div className="voice-footer-bar">
                  <Button variant="ghost" size="sm" onClick={onClose}>
                    CANCEL
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    className="btn-solid"
                    disabled={!selectedSongId || isSavingSongVoice}
                    onClick={() => void handleSaveFromSong()}
                  >
                    {isSavingSongVoice ? (
                      <>
                        <Loader2 size={13} className="song-spin" />
                        <span>SAVING…</span>
                      </>
                    ) : (
                      <span>{createCredits !== null ? `SAVE VOICE · ${createCredits} CR` : 'SAVE VOICE'}</span>
                    )}
                  </Button>
                </div>
              </>
            ) : (
              <>
                {source === 'record' && (
                  <div className="voice-meter-box">
                    <div className="voice-meter-head">
                      <span className="voice-meter-status">
                        {isRecordingSample && <span className="voice-rec-dot" />}
                        <span>
                          {isRecordingSample
                            ? 'RECORDING SAMPLE'
                            : `RECORD ${minSampleSec}–${maxSampleSec}S CLEAN VOCAL`}
                        </span>
                      </span>
                      <span className="voice-file-eta">
                        {isRecordingSample
                          ? formatTenths(sampleRecordSec)
                          : `${stagedClips.length} CLIP${stagedClips.length === 1 ? '' : 'S'}`}
                      </span>
                    </div>
                    <MeterBars level={sampleMicLevel} active={isRecordingSample} />
                    <div className="voice-footer-actions">
                      {isRecordingSample ? (
                        <Button
                          variant="danger"
                          size="sm"
                          onClick={() => void handleStopSampleRecord()}
                        >
                          <Square size={12} />
                          <span>STOP TAKE</span>
                        </Button>
                      ) : (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => void handleStartSampleRecord()}
                        >
                          <Mic size={12} />
                          <span>{stagedClips.length > 0 ? 'RECORD ANOTHER' : 'START RECORDING'}</span>
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                {source === 'upload' && (
                  <>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="audio/*,.wav,.mp3,.flac,.ogg,.m4a,.webm,.aac"
                      multiple
                      className="hidden-file-input"
                      onChange={(e) => {
                        if (e.target.files && e.target.files.length > 0) {
                          addFiles(e.target.files, false);
                        }
                        e.target.value = '';
                      }}
                    />
                    <div
                      role="button"
                      tabIndex={0}
                      className={`voice-upload-zone ${isDragging ? 'drag-over' : ''}`}
                      onClick={() => fileInputRef.current?.click()}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          fileInputRef.current?.click();
                        }
                      }}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setIsDragging(true);
                      }}
                      onDragLeave={() => setIsDragging(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setIsDragging(false);
                        if (e.dataTransfer.files?.length) {
                          addFiles(e.dataTransfer.files, false);
                        }
                      }}
                    >
                      <UploadCloud size={22} className="voice-upload-icon" />
                      <span className="voice-upload-title">
                        DROP OR SELECT VOCAL AUDIO ({minSampleSec}–{maxSampleSec}S)
                      </span>
                      <span className="voice-upload-sub">
                        WAV, FLAC, MP3, OGG, M4A · Saves ready immediately
                      </span>
                    </div>
                  </>
                )}

                {stagedClips.length > 0 && (
                  <div className="voice-clip-strip">
                    {stagedClips.slice(0, 4).map((clip) => {
                      const isPlaying = playingClipId === clip.id;
                      return (
                        <span key={clip.id} className="voice-clip-chip">
                          <button
                            type="button"
                            className="voice-clip-chip-rm"
                            aria-label={isPlaying ? `Pause ${clip.name}` : `Play ${clip.name}`}
                            onClick={() => togglePlayStaged(clip)}
                          >
                            {isPlaying ? <Pause size={10} /> : <Play size={10} />}
                          </button>
                          <span className="voice-clip-chip-txt">
                            {clip.name}
                            {clip.durationSec ? ` ${formatDuration(clip.durationSec)}` : ''}
                          </span>
                          <button
                            type="button"
                            className="voice-clip-chip-rm"
                            aria-label={`Remove ${clip.name}`}
                            onClick={() => removeStagedClip(clip.id)}
                          >
                            ×
                          </button>
                        </span>
                      );
                    })}
                    {stagedClips.length > 4 && (
                      <span className="voice-file-eta">+{stagedClips.length - 4} more</span>
                    )}
                  </div>
                )}

                <div className="voice-footer-bar">
                  <Button variant="ghost" size="sm" onClick={onClose}>
                    CANCEL
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    className="btn-solid"
                    disabled={!canAdvanceFromStep1}
                    onClick={() => setWizardStep(2)}
                  >
                    NEXT: RIGHTS →
                  </Button>
                </div>
              </>
            )}
          </>
        )}

        {/* STEP 2: RIGHTS — WHOSE VOICE IS THIS? */}
        {!isSingleStepBypass && wizardStep === 2 && (
          <>
            {isCaptureMode && (
              <div className="voice-file-card">
                <div className="voice-file-info">
                  <button
                    type="button"
                    className={`voice-picker-play ${isPlayingCapture ? 'playing' : ''}`}
                    disabled={!capturePreviewUrl}
                    aria-label={isPlayingCapture ? 'Pause capture preview' : 'Play capture preview'}
                    onClick={togglePlayCapture}
                  >
                    {isPlayingCapture ? <Pause size={11} /> : <Play size={11} />}
                  </button>
                  <div className="voice-file-meta">
                    <span className="voice-file-name">{displayVoiceName}</span>
                    <span className="voice-file-sub">
                      {formatDuration(Math.round(capture?.durationSec ?? 0))} selection · Verification required
                    </span>
                  </div>
                </div>
              </div>
            )}

            <span className="voice-refine-label">2. RIGHTS — WHOSE VOICE IS THIS?</span>

            <div className="voice-rights-grid" role="radiogroup" aria-label="Voice rights">
              <button
                type="button"
                role="radio"
                aria-checked={ownershipMode === 'self'}
                className={`voice-rights-card ${ownershipMode === 'self' ? 'active-self' : ''}`}
                onClick={() => setOwnershipMode('self')}
              >
                <span className="voice-rights-title">
                  <User size={13} aria-hidden="true" />
                  <span>MY VOICE</span>
                </span>
                <span className="voice-rights-desc">
                  Quick spoken phrase &amp; 2s hum check.
                </span>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={ownershipMode === 'other'}
                className={`voice-rights-card ${ownershipMode === 'other' ? 'active-other' : ''}`}
                onClick={() => setOwnershipMode('other')}
              >
                <span className="voice-rights-title">
                  <Users size={13} aria-hidden="true" />
                  <span>SOMEONE I KNOW</span>
                </span>
                <span className="voice-rights-desc">
                  Written consent &amp; signed authorization.
                </span>
              </button>
            </div>

            <div className="voice-provenance-banner is-owned">
              <ShieldCheck size={14} aria-hidden="true" />
              <span>Owned Rawchunks songs verify automatically.</span>
            </div>

            {ownershipMode === 'self' && (
              <div className="voice-consent-note">
                <div
                  className="voice-checkbox-row"
                  onClick={(e) => {
                    if ((e.target as HTMLElement).closest('[role="checkbox"]')) return;
                    setBiometricConsent((prev) => !prev);
                  }}
                >
                  <Checkbox
                    checked={biometricConsent}
                    onCheckedChange={setBiometricConsent}
                  />
                  <span className="voice-detail">
                    One-time voice match only — your live check recording is deleted immediately
                    after verification.
                  </span>
                </div>
              </div>
            )}

            <div className="voice-footer-bar">
              {!isCaptureMode ? (
                <Button variant="ghost" size="sm" onClick={() => goBackToStep(1)}>
                  ← BACK
                </Button>
              ) : (
                <Button variant="ghost" size="sm" onClick={onClose}>
                  CANCEL
                </Button>
              )}
              <Button
                variant="primary"
                size="sm"
                className="btn-solid"
                disabled={!canAdvanceFromStep2}
                onClick={() => {
                  if (ownershipMode) void startVerification(ownershipMode);
                }}
              >
                {createCredits !== null ? `CONTINUE · ${createCredits} CR` : 'CONTINUE'}
              </Button>
            </div>
          </>
        )}

        {/* STEP 3: CHECK (SCREENING / LIVE CHECK / SIGNED CONSENT / BLOCKED / EXPIRED) */}
        {wizardStep === 3 && (
          <>
            {checkStage === 'screening' && (
              <div className="picker-status-box" role="status">
                <Loader2 size={20} className="song-spin picker-card-icon" />
                <span className="picker-status-title">CHECKING VOCAL SAMPLE…</span>
                <span className="picker-status-desc">
                  {createCredits !== null
                    ? `Preparing verification for ${displayVoiceName}. Saves ready at ${createCredits} CR.`
                    : `Preparing verification for ${displayVoiceName}.`}
                </span>
              </div>
            )}

            {checkStage === 'challenge' && challenge && (
              <>
                <p className="voice-detail" style={{ margin: 0 }}>
                  Confirm <strong>{displayVoiceName}</strong> is yours. Read the phrase aloud, then
                  hold a 2-second hum. Saves ready immediately.
                </p>

                <div className="voice-prompt">
                  <div className="voice-prompt-head">
                    <span className="voice-prompt-label">MY VOICE · LIVE CHECK</span>
                    <div className="voice-prompt-meta">
                      <span>
                        ATTEMPT {attemptNum} / {maxAttempts}
                      </span>
                      <span className={`voice-timer ${timerTone(secondsLeft)}`}>
                        <Clock size={11} aria-hidden="true" />
                        <span>{formatCountdown(secondsLeft)}</span>
                      </span>
                    </div>
                  </div>
                  <p className="voice-prompt-phrase">“{challenge.phrase}”</p>
                  <span className="voice-prompt-hum">
                    <AudioLines size={12} aria-hidden="true" />
                    <span>Then hold a steady hum for 2 seconds</span>
                  </span>
                </div>

                <div className="voice-meter-box">
                  <div className="voice-meter-head">
                    <span className="voice-meter-status">
                      {isRecordingChallenge && <span className="voice-rec-dot" />}
                      <span>
                        {isRecordingChallenge
                          ? isNarrow
                            ? 'MIC LIVE'
                            : 'RECORDING LIVE CHECK'
                          : recordedClip
                            ? 'TAKE CAPTURED'
                            : 'READY TO RECORD'}
                      </span>
                    </span>
                    <span className="voice-file-eta">
                      {isRecordingChallenge
                        ? `${formatTenths(recordingSec)}${!isNarrow && micLevel > 0.08 ? ' · CLEAR SIGNAL' : ''}`
                        : recordedClip
                          ? formatTenths(recordedClip.durationSec)
                          : 'MIC'}
                    </span>
                  </div>
                  <MeterBars level={micLevel} active={isRecordingChallenge} />
                </div>

                {challengeFeedback && (
                  <div
                    className={`picker-status-box ${challengeFeedback.kind === 'error' ? 'error' : ''}`}
                    role="alert"
                  >
                    <span className="picker-status-desc">{challengeFeedback.text}</span>
                  </div>
                )}

                <div className="voice-consent-note">
                  <span className="voice-detail">
                    ✓ One-time voice match only — your live check recording is deleted immediately
                    after verification.
                  </span>
                </div>

                <div className="voice-footer-bar">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={isSubmittingLive}
                    onClick={() => {
                      cancelChallengeRecording();
                      goBackToStep(2);
                    }}
                  >
                    ← BACK
                  </Button>

                  <div className="voice-footer-actions">
                    {(isRecordingChallenge || recordedClip) && (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={isSubmittingLive}
                        onClick={handleRetakeLive}
                      >
                        RETAKE
                      </Button>
                    )}

                    {recordedClip && !isRecordingChallenge && (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={isSubmittingLive}
                        onClick={togglePlayRecordedClip}
                      >
                        {isPlayingClip ? <Pause size={12} /> : <Play size={12} />}
                      </Button>
                    )}

                    {isRecordingChallenge ? (
                      <Button
                        variant="primary"
                        size="sm"
                        className="btn-solid"
                        disabled={isSubmittingLive}
                        onClick={() => void handleStopAndSaveLive()}
                      >
                        STOP &amp; SAVE
                      </Button>
                    ) : recordedClip ? (
                      <Button
                        variant="primary"
                        size="sm"
                        className="btn-solid"
                        disabled={!canSubmitChallenge}
                        onClick={() => void submitLiveBlob(recordedClip)}
                      >
                        {isSubmittingLive ? (
                          <>
                            <Loader2 size={13} className="song-spin" />
                            <span>VERIFYING…</span>
                          </>
                        ) : (
                          <span>VERIFY &amp; SAVE</span>
                        )}
                      </Button>
                    ) : (
                      <Button
                        variant="primary"
                        size="sm"
                        className="btn-solid"
                        disabled={secondsLeft <= 0 || isSubmittingLive}
                        onClick={() => void handleStartChallengeRecord()}
                      >
                        <Mic size={12} />
                        <span>RECORD LIVE CHECK</span>
                      </Button>
                    )}
                  </div>
                </div>
              </>
            )}

            {checkStage === 'attesting' && attestation && (
              <>
                <div className="voice-prompt is-consent">
                  <div className="voice-prompt-head">
                    <span className="voice-prompt-label">3. CHECK · SIGNED CONSENT</span>
                    {clausesPager.totalPages > 1 && (
                      <Pager
                        page={clausesPager.page}
                        totalPages={clausesPager.totalPages}
                        onPageChange={clausesPager.setPage}
                        label="clauses"
                      />
                    )}
                  </div>

                  <ul className="voice-clauses-list">
                    {clausesPager.items.map((clause, idx) => (
                      <li key={`${clausesPager.page}-${idx}`} className="voice-clause-item">
                        • {clause}
                      </li>
                    ))}
                  </ul>

                  <div className="voice-consent-note">
                    <div
                      className="voice-checkbox-row"
                      onClick={(e) => {
                        if ((e.target as HTMLElement).closest('[role="checkbox"]')) return;
                        setAttestAgreed((prev) => !prev);
                      }}
                    >
                      <Checkbox
                        checked={attestAgreed}
                        onCheckedChange={setAttestAgreed}
                      />
                      <span className="voice-detail">
                        I confirm these terms and hold signed vocalist authorization.
                      </span>
                    </div>
                  </div>

                  <div className="voice-signer-strip">
                    <span>
                      SIGNER{' '}
                      <strong className="voice-signer-addr">
                        {signer ? formatAddress(signer.address) : 'CONNECT WALLET'}
                      </strong>
                    </span>
                    <span className={`voice-timer is-cyan ${timerTone(attestSecondsLeft)}`}>
                      <Clock size={11} aria-hidden="true" />
                      <span>{formatCountdown(attestSecondsLeft)}</span>
                    </span>
                  </div>
                </div>

                {signError && (
                  <div className="picker-status-box error" role="alert">
                    <span className="picker-status-desc">{signError}</span>
                  </div>
                )}

                <div className="voice-footer-bar">
                  <span className="voice-file-eta">Saves ready · {createCredits} CR</span>
                  <div className="voice-footer-actions">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={isSigning}
                      onClick={() => goBackToStep(2)}
                    >
                      ← BACK
                    </Button>
                    <Button
                      variant="accent"
                      size="sm"
                      disabled={!canSignAttestation(attestAgreed, Boolean(signer), isSigning)}
                      onClick={() => void handleSignAttestation()}
                    >
                      {isSigning ? (
                        <>
                          <Loader2 size={13} className="song-spin" />
                          <span>SIGNING…</span>
                        </>
                      ) : (
                        <span>SIGN &amp; SAVE</span>
                      )}
                    </Button>
                  </div>
                </div>
              </>
            )}

            {(checkStage === 'blocked' || checkStage === 'expired') && (
              <>
                <div className="picker-status-box error" role="alert">
                  <ShieldAlert size={20} color="var(--error)" />
                  <span className="picker-status-title">
                    {checkStage === 'expired' ? 'VERIFICATION EXPIRED' : 'CANNOT USE THIS AUDIO'}
                  </span>
                  <span className="picker-status-desc">
                    {blockError || 'Please choose a clean, authorized vocal recording.'}
                  </span>
                </div>

                <div className="voice-footer-bar">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => goBackToStep(effectiveOwnedBypass ? 1 : isCaptureMode ? 2 : 1)}
                  >
                    ← BACK
                  </Button>
                  {checkStage === 'expired' && ownershipMode && (
                    <Button
                      variant="primary"
                      size="sm"
                      className="btn-solid"
                      onClick={() => void startVerification(ownershipMode)}
                    >
                      TRY AGAIN
                    </Button>
                  )}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
};
