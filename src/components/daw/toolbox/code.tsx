import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import {
  ChevronDown,
  Maximize2,
  Play,
  Plus,
  Snowflake,
  Sparkles,
  Terminal,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { useDawStore } from '@/lib/daw/store';
import type { DAWTrack, PianoRollNote } from '@/lib/daw/types';
import { dawEngine } from '@/lib/daw/engine';
import { extractContext } from '@/lib/daw/context';
import { resolveComposerCredits } from '@/lib/daw/pricing';
import { NOTE_TO_SEMITONE, SHARP_NOTES } from '@/lib/audio/theory';
import {
  GM_DRUM_KIT,
  getScaleAndChordReference,
  validateStrudelPattern,
} from '@/lib/daw/strudel/parse';
import {
  findModifierCalls,
  readModifier,
  removeModifier,
  setModifier,
  type MacroMethod,
} from '@/lib/daw/strudel/modify';
import { composePattern } from '@/lib/api/editing';
import { readNdjson, runPaid, UnpaidError } from '@/lib/api/stream';
import { readTimed } from '@/lib/storage/quota';
import { openGate } from '@/lib/gate';
import type { Options } from '@/hooks/use-options';
import { useSession } from '@/hooks/use-session';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { Slider } from '@/components/ui/slider';
import { Tooltip } from '@/components/ui/tooltip';
import {
  ActiveInstrumentRow,
  EmptyInstrumentCard,
  InstrumentInstanceSwitcher,
  InstrumentModalTabs,
  InstrumentPlayButton,
  SynthVersionPills,
  useInstrumentModal,
  useModalTabSwitch,
} from './shared';
import {
  DRAFT_CODE_PREVIEW_ID,
  LayerPreviewButton,
  clearDraftPreview,
  previewCodeLayer,
} from './preview';

export interface StrudelProps {
  active?: boolean;
  track?: DAWTrack;
}

interface ConsoleEntry {
  time: string;
  level: 'info' | 'ok' | 'warn' | 'err';
  text: string;
}

interface PatternStreamEvent {
  type?: string;
  targetLayers?: string[];
  archetypeLabel?: string;
  step?: string;
  text?: string;
  code?: string;
  message?: string;
}

const isPatternTrack = (t?: DAWTrack | null): t is DAWTrack =>
  Boolean(t && (t.type === 'strudel' || t.instrumentKind === 'pattern'));

const DEFAULT_FALLBACK_PATTERN = "s('bd*4, [~ cp]*2, [~ ch]*4').lpf(4200)";

const QUICK_CHIPS: ReadonlyArray<{
  id: string;
  label: string;
  desc: string;
  method?: MacroMethod;
  apply: (code: string) => string;
}> = [
  {
    id: 'revSpeed',
    label: '.speed(-1)',
    desc: 'Toggle reverse playback direction (.speed(-1))',
    method: 'speed',
    apply: (src) => {
      const base = src.trim() || DEFAULT_FALLBACK_PATTERN;
      const current = readModifier(base, 'speed', 1);
      return current < 0
        ? removeModifier(base, 'speed')
        : setModifier(base, 'speed', -1, DEFAULT_FALLBACK_PATTERN);
    },
  },
  {
    id: 'jux',
    label: '.jux(rev)',
    desc: 'Stereo split with reversed right channel',
    method: 'jux',
    apply: (src) => {
      const base = src.trim() || DEFAULT_FALLBACK_PATTERN;
      return findModifierCalls(base, 'jux').length > 0 ? removeModifier(base, 'jux') : `${base}.jux(rev)`;
    },
  },
  {
    id: 'rev',
    label: '.rev()',
    desc: 'Reverse pattern event order',
    method: 'rev',
    apply: (src) => {
      const base = src.trim() || DEFAULT_FALLBACK_PATTERN;
      return findModifierCalls(base, 'rev').length > 0 ? removeModifier(base, 'rev') : `${base}.rev()`;
    },
  },
  {
    id: 'fast2',
    label: '.fast(2)',
    desc: 'Double pattern cycle speed',
    method: 'fast',
    apply: (src) => {
      const base = src.trim() || DEFAULT_FALLBACK_PATTERN;
      return findModifierCalls(base, 'fast').length > 0
        ? removeModifier(base, 'fast')
        : setModifier(removeModifier(base, 'slow'), 'fast', 2, DEFAULT_FALLBACK_PATTERN);
    },
  },
  {
    id: 'slow2',
    label: '.slow(2)',
    desc: 'Halve pattern cycle speed',
    method: 'slow',
    apply: (src) => {
      const base = src.trim() || DEFAULT_FALLBACK_PATTERN;
      return findModifierCalls(base, 'slow').length > 0
        ? removeModifier(base, 'slow')
        : setModifier(removeModifier(base, 'fast'), 'slow', 2, DEFAULT_FALLBACK_PATTERN);
    },
  },
  {
    id: 'room',
    label: '.room()',
    desc: 'Toggle stereo hall ambience (.room(0.35))',
    method: 'room',
    apply: (src) => {
      const base = src.trim() || DEFAULT_FALLBACK_PATTERN;
      return findModifierCalls(base, 'room').length > 0
        ? removeModifier(base, 'room')
        : setModifier(base, 'room', 0.35, DEFAULT_FALLBACK_PATTERN);
    },
  },
  {
    id: 'delay',
    label: '.delay()',
    desc: 'Toggle tempo echo send (.delay(0.25))',
    method: 'delay',
    apply: (src) => {
      const base = src.trim() || DEFAULT_FALLBACK_PATTERN;
      return findModifierCalls(base, 'delay').length > 0
        ? removeModifier(base, 'delay')
        : setModifier(base, 'delay', 0.25, DEFAULT_FALLBACK_PATTERN);
    },
  },
  {
    id: 'prob',
    label: '? PROB',
    desc: 'Toggle probabilistic hit degradation (? / .degrade())',
    method: 'degrade',
    apply: (src) => {
      const base = src.trim() || DEFAULT_FALLBACK_PATTERN;
      if (base.includes('?')) {
        return base.split('?').join('');
      }
      const quoteIdx = base.indexOf("'");
      const endQuoteIdx = quoteIdx >= 0 ? base.indexOf("'", quoteIdx + 1) : -1;
      if (quoteIdx >= 0 && endQuoteIdx > quoteIdx + 1) {
        return `${base.slice(0, endQuoteIdx)}?${base.slice(endQuoteIdx)}`;
      }
      return findModifierCalls(base, 'degrade').length > 0
        ? removeModifier(base, 'degrade')
        : `${base}.degrade()`;
    },
  },
];

function insertDrumVoiceToken(currentCode: string, canonicalVoice: string): string {
  const trimmed = currentCode.trim();
  if (!trimmed) {
    return `s('${canonicalVoice}*4')`;
  }
  const singleStart = trimmed.indexOf("s('");
  if (singleStart >= 0) {
    const endQuote = trimmed.indexOf("'", singleStart + 3);
    if (endQuote > singleStart + 3) {
      return `${trimmed.slice(0, endQuote)}, ${canonicalVoice}${trimmed.slice(endQuote)}`;
    }
  }
  const doubleStart = trimmed.indexOf('s("');
  if (doubleStart >= 0) {
    const endQuote = trimmed.indexOf('"', doubleStart + 3);
    if (endQuote > doubleStart + 3) {
      return `${trimmed.slice(0, endQuote)}, ${canonicalVoice}${trimmed.slice(endQuote)}`;
    }
  }
  return `stack(${trimmed}, s('${canonicalVoice}*2'))`;
}

const formatPercent = (val: number) => `${Math.round(val * 100)}%`;

function parsePitchNameToMidi(raw: string): number {
  const s = raw.trim().toUpperCase();
  if (s.length < 2 || s.length > 4) return 60;
  const c0 = s.charCodeAt(0);
  if (c0 < 65 || c0 > 71) return 60;
  let idx = 1;
  if (idx < s.length && (s[idx] === '#' || s[idx] === 'B')) {
    idx += 1;
  }
  const noteName = s.slice(0, idx);
  const octStr = s.slice(idx);
  const semi = NOTE_TO_SEMITONE[noteName];
  if (semi === undefined || !octStr) return 60;
  const oct = parseInt(octStr, 10);
  if (!Number.isFinite(oct)) return 60;
  return Math.max(0, Math.min(127, (oct + 1) * 12 + semi));
}

function midiNumberToPitch(midi: number): string {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  const pc = ((clamped % 12) + 12) % 12;
  const oct = Math.floor(clamped / 12) - 1;
  return `${SHARP_NOTES[pc]}${oct}`;
}

/**
 * Deterministically extracts concrete `PianoRollNote[]` from parsed pattern note events
 * so freezing a live pattern track preserves editable MIDI alongside its frozen audio clip.
 */
export function extractStrudelMidiNotes(
  patternCode: string,
  timeSignature: [number, number] = [4, 4],
): PianoRollNote[] {
  const trimmed = patternCode.trim();
  if (!trimmed) return [];
  const validation = validateStrudelPattern(trimmed);
  if (!validation.valid) return [];

  const parsed = validation.pattern;
  const cycles = parsed.cycles.length > 0 ? parsed.cycles : [parsed.events];
  const effectiveRate = Math.max(0.1, parsed.effectiveBarRate || 1);
  const beatsPerBar = Math.max(1, (timeSignature[0] || 4) * (4 / Math.max(1, timeSignature[1] || 4)));
  const stepsPerCycle = (beatsPerBar * 4) / effectiveRate;

  const extracted: PianoRollNote[] = [];
  let seq = 0;
  for (let cyc = 0; cyc < cycles.length; cyc++) {
    const cycleEvents = cycles[cyc] ?? [];
    for (const ev of cycleEvents) {
      if (ev.type !== 'note') continue;
      const baseMidi = parsePitchNameToMidi(ev.value);
      const speedVal =
        typeof ev.speed === 'number' && Number.isFinite(ev.speed) && ev.speed !== 0
          ? Math.abs(ev.speed)
          : 1;
      const speedSemi = speedVal !== 1 ? 12 * Math.log2(speedVal) : 0;
      const exactMidi = Math.max(0, Math.min(127, baseMidi + speedSemi));
      const midi = Math.round(exactMidi);
      const fracBend = Number((exactMidi - midi).toFixed(3));
      const startTime = Number(((cyc + Math.max(0, ev.time)) * stepsPerCycle).toFixed(3));
      const duration = Math.max(0.25, Number((Math.max(0.05, ev.duration) * stepsPerCycle).toFixed(3)));
      const velocity = Math.max(0.05, Math.min(1, Number((ev.gain ?? 0.8).toFixed(3))));
      extracted.push({
        id: `frz-midi-${cyc}-${seq++}`,
        pitch: midiNumberToPitch(midi),
        midi,
        startTime,
        duration,
        velocity,
        ...(Math.abs(fracBend) > 1e-3 ? { pitchBend: fracBend } : {}),
        ...(ev.accent ? { accent: true } : {}),
        ...(ev.slide ? { glide: true } : {}),
      });
    }
  }
  extracted.sort((a, b) => a.startTime - b.startTime || a.midi - b.midi);
  return extracted;
}

export const Strudel: React.FC<StrudelProps> = ({ track, active = true }) => {
  const { refreshSession, refreshCredits } = useSession();
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const setSelectedTrackId = useDawStore((s) => s.setSelectedTrackId);
  const addTrack = useDawStore((s) => s.addTrack);
  const addInstrumentTrack = useDawStore((s) => s.addInstrumentTrack);
  const updateStrudelCode = useDawStore((s) => s.updateStrudelCode);
  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const meterMap = useDawStore((s) => s.meterMap);
  const tempoMap = useDawStore((s) => s.tempoMap);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const songId = useDawStore((s) => s.songId);
  const keyScale = useDawStore((s) => s.songScore?.key || s.keyScale);
  const stylePrompt = useDawStore((s) => s.stylePrompt);
  const selection = useDawStore((s) => s.selection);

  const patternTrack =
    (isPatternTrack(track) ? track : null) ||
    tracks.find((t) => t.id === selectedTrackId && isPatternTrack(t)) ||
    tracks.find((t) => isPatternTrack(t));

  const starters = useMemo(() => {
    const chordRef = getScaleAndChordReference(keyScale || 'C minor');
    const prog = chordRef.defaultProgression.join(' ');
    const bassProg = chordRef.bassRoots.slice(0, 4).join(' ');
    const scale = chordRef.scaleNotes;
    const arpNotes = [0, 2, 4, 6, 4, 2]
      .map((deg) => `${(scale[deg % scale.length] || 'C').toLowerCase()}${deg >= 6 ? 4 : 3}`)
      .join(' ');
    const b0 = chordRef.bassRoots[0] || 'c2';
    const b2 = chordRef.bassRoots[2] || 'eb2';
    const b3 = chordRef.bassRoots[3] || 'f2';
    const b4 = chordRef.bassRoots[4] || 'g2';
    const b5 = chordRef.bassRoots[5] || 'ab2';

    return [
      {
        label: '16-DRUM',
        desc: '16-voice drum kit stack with stereo percussion',
        code: "stack(s('bd*4, [~ sd]*2, [~ cp]*2, crash/4'), s('ch*8, [~ oh]*2, ride/2').pan(-0.35), s('rim(3,8), [lt mt ht]/2, [tamb shaker]*4, [perc1 perc2 cb]/2').pan(0.35).room(0.25))",
      },
      {
        label: 'STACK CHORDS',
        desc: 'Layered chords, bassline, and drums in song key',
        code: `stack(note('<${prog}>').s('rhodes').lpf(2200).room(0.45), note('<${bassProg}>').s('sawtooth').lpf(680), s('bd*4, [~ cp]*2, ch*8').gain(0.85))`,
      },
      {
        label: 'STEREO JUX',
        desc: 'Wide stereo split with reversed right channel',
        code: `note('${arpNotes}').s('triangle').jux(rev).lpf(2800).delay(0.25).room(0.35)`,
      },
      {
        label: 'REV CHOP',
        desc: 'Reverse playback chop using negative speed (-1)',
        code: `stack(s('bd [~ sd] [ch oh] [rim perc1]').speed(-1).lpf(3600).delay(0.25), note('<${prog}>').s('supersaw').speed(-1).slow(2).room(0.5))`,
      },
      {
        label: 'NESTED CAT',
        desc: 'Multi-cycle nested cat() rhythmic progression',
        code: "cat(s('bd*4, ch*8, [~ cp]*2'), cat(s('bd(3,8), [~ sd]*2, shaker*8, perc1(5,8)'), s('bd [lt mt] [sd ht] [rim perc2], ride*4'))).room(0.25)",
      },
      {
        label: 'ACID',
        desc: 'Key-locked acid bassline with resonant filter',
        code: `note('<[${b0} [${b0} ${b4}] ${b2} [${b3} ${b4}]] [${b5} [${b5} ${b2}] ${b3} [${b4} ${b0}]]>').s('sawtooth').lpf(920).delay(0.2)`,
      },
    ];
  }, [keyScale]);

  const ensureCodeTrack = () => patternTrack ?? addTrack('strudel', 'Code', { openModal: false });

  const audioTracks = tracks.filter(
    (t) => t.type !== 'strudel' && t.type !== 'pianoroll' && t.type !== 'sequencer',
  );

  const queryClient = useContext(QueryClientContext);
  const [optionsSnapshot, setOptionsSnapshot] = useState<Options | undefined>(
    () => queryClient?.getQueryData<Options>(['music-options']) ?? readTimed<Options>('music:options')?.data,
  );
  useEffect(() => {
    const sync = () => {
      const next =
        queryClient?.getQueryData<Options>(['music-options']) ?? readTimed<Options>('music:options')?.data;
      if (next) setOptionsSnapshot(next);
    };
    sync();
    if (!queryClient) return;
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] === 'music-options') sync();
    });
  }, [queryClient]);
  const composeCredits = useMemo(
    () => resolveComposerCredits(optionsSnapshot?.editing),
    [optionsSnapshot?.editing],
  );

  const initialTrackCode = patternTrack?.patternCode ?? patternTrack?.strudelCode ?? '';
  const [code, setCode] = useState<string>(initialTrackCode);
  const [aiPrompt, setAiPrompt] = useState<string>('');
  const [refTrackId, setRefTrackId] = useState<string>('auto');
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [isFreezing, setIsFreezing] = useState<boolean>(false);
  const [consoleLogs, setConsoleLogs] = useState<ConsoleEntry[]>(() => [
    { time: new Date().toLocaleTimeString(), level: 'info', text: `READY · ${bpm} BPM` },
  ]);
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [hasError, setHasError] = useState<boolean>(false);
  const [focusPane, setFocusPane] = useState<'code' | 'prompt'>('code');

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const codeSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { isModalOpen, setIsModalOpen } = useInstrumentModal({
    tool: 'strudel',
    ownerId: 'code',
    trackId: patternTrack?.id,
    active,
    createGuideTarget: 'code.create',
    createDescription: 'Create a live pattern track to write or generate sequences.',
    modalStepIds: ['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7'],
    focusForStep: (step) => (step.id === 'N1' ? 'textarea' : undefined),
    onGuideStep: (step) => {
      if (step.id === 'N4') setFocusPane('prompt');
    },
  });
  useModalTabSwitch('pattern', setIsModalOpen);

  // Live deterministic AST validation & pattern telemetry ribbon
  const livePreview = useMemo(() => {
    const trimmed = code.trim();
    if (!trimmed) {
      return {
        valid: true,
        error: '',
        events: [] as ReturnType<typeof validateStrudelPattern>['pattern']['events'],
        cycles: 0,
        layers: 0,
        drumVoices: 0,
        isReversed: false,
        isStereo: false,
      };
    }
    const validation = validateStrudelPattern(trimmed);
    const parsed = validation.pattern;
    const cycleEvents = parsed.cycles?.[0] ?? parsed.events ?? [];
    const allEvents = parsed.cycles?.length ? parsed.cycles.flat() : cycleEvents;
    const layerIds = new Set<number>();
    const drumIds = new Set<number>();
    let isStereo = false;
    for (const ev of allEvents) {
      if (ev.voiceId !== undefined) layerIds.add(ev.voiceId);
      if (ev.drumVoiceId !== undefined) drumIds.add(ev.drumVoiceId);
      if (ev.pan !== undefined && Math.abs(ev.pan) > 0.05) isStereo = true;
    }
    return {
      valid: validation.valid,
      error: validation.errors[0] || '',
      events: cycleEvents.slice(0, 48),
      cycles: Math.max(1, parsed.cycleCount || parsed.cycles?.length || 1),
      layers: Math.max(1, layerIds.size),
      drumVoices: drumIds.size,
      isReversed: Boolean(parsed.isReversed || allEvents.some((e) => e.reversed)),
      isStereo,
    };
  }, [code]);

  const appendLog = (level: ConsoleEntry['level'], text: string) => {
    setConsoleLogs((prev) => [
      ...prev.slice(-20),
      { time: new Date().toLocaleTimeString(), level, text },
    ]);
  };

  const flushPendingCodeSync = (trackId: string, nextCode: string) => {
    if (codeSyncTimerRef.current) {
      clearTimeout(codeSyncTimerRef.current);
      codeSyncTimerRef.current = null;
    }
    updateStrudelCode(trackId, nextCode);
  };

  const scheduleCodeSync = (trackId: string, nextCode: string) => {
    if (codeSyncTimerRef.current) clearTimeout(codeSyncTimerRef.current);
    codeSyncTimerRef.current = setTimeout(() => {
      codeSyncTimerRef.current = null;
      updateStrudelCode(trackId, nextCode);
    }, 180);
  };

  useEffect(() => {
    return () => {
      if (codeSyncTimerRef.current) {
        clearTimeout(codeSyncTimerRef.current);
        codeSyncTimerRef.current = null;
      }
      clearDraftPreview(DRAFT_CODE_PREVIEW_ID);
    };
  }, []);

  // Cancel any draft preview cleanly when switching between pattern tracks
  useEffect(() => {
    clearDraftPreview(DRAFT_CODE_PREVIEW_ID);
  }, [patternTrack?.id]);

  useEffect(() => {
    const trackCode = patternTrack?.patternCode ?? patternTrack?.strudelCode;
    if (!patternTrack || trackCode === undefined) return;
    if (!codeSyncTimerRef.current && trackCode !== code) {
      setCode(trackCode);
    }
  }, [patternTrack?.id, patternTrack?.activeVersionId, patternTrack?.strudelCode, patternTrack?.patternCode]);

  // Keep running pattern schedule locked to BPM, meter, and tempo map changes
  useEffect(() => {
    if (!isPlaying || !isRunning || !code.trim()) return;
    if (patternTrack?.frozen) return;
    if (patternTrack) {
      dawEngine.scheduleStrudel(patternTrack.id, code, bpm);
    } else {
      previewCodeLayer({ code, bpm });
    }
  }, [bpm, timeSignature, meterMap, tempoMap]);

  const handleEvaluate = async (overrideCode?: string) => {
    const targetCode = overrideCode !== undefined ? overrideCode : code;
    if (!targetCode.trim()) {
      appendLog('warn', 'Buffer is empty. Enter a pattern statement.');
      return;
    }

    try {
      const validation = validateStrudelPattern(targetCode);
      if (!validation.valid) {
        throw new Error(validation.errors.join(' ') || 'Invalid pattern syntax');
      }
      clearDraftPreview(DRAFT_CODE_PREVIEW_ID);
      const target = ensureCodeTrack();
      if (target.frozen) {
        toast.info('Unfreeze pattern track to audition live changes');
        return;
      }
      flushPendingCodeSync(target.id, targetCode);
      dawEngine.scheduleStrudel(target.id, targetCode, bpm);
      if (!isPlaying) {
        await dawEngine.startTransport();
      }
      setIsRunning(true);
      setHasError(false);
      const flags = [
        `${validation.pattern.cycleCount}C`,
        validation.pattern.isReversed ? 'REV' : '',
      ]
        .filter(Boolean)
        .join(' · ');
      appendLog('ok', `Pattern synced at ${bpm} BPM (${flags})`);
    } catch (err: unknown) {
      const msg = sanitizeUiError(err, 'Syntax or evaluation error');
      setHasError(true);
      appendLog('err', msg);
    }
  };

  const isFrozen = Boolean(patternTrack?.frozen);

  const handleFreezePattern = async () => {
    if (isFreezing) return;
    if (patternTrack?.frozen) {
      setIsFreezing(true);
      try {
        const ok = await useDawStore.getState().unfreezeTrack(patternTrack.id);
        if (ok) {
          appendLog('info', `Unfroze "${patternTrack.name}" to live pattern`);
          toast.success(`Unfroze "${patternTrack.name}"`);
        }
      } catch (err) {
        const msg = sanitizeUiError(err, 'Pattern unfreeze failed');
        appendLog('err', msg);
        toast.error(msg);
      } finally {
        setIsFreezing(false);
      }
      return;
    }
    const trimmed = code.trim();
    if (!trimmed) {
      toast.info('Enter pattern code before freezing to a clip');
      return;
    }
    const validation = validateStrudelPattern(trimmed);
    if (!validation.valid) {
      toast.error(validation.errors.join(' ') || 'Fix pattern syntax before freezing');
      return;
    }
    setIsFreezing(true);
    try {
      clearDraftPreview(DRAFT_CODE_PREVIEW_ID);
      const target = ensureCodeTrack();
      flushPendingCodeSync(target.id, trimmed);
      const ok = await useDawStore.getState().freezeTrack(target.id);
      if (ok) {
        setIsRunning(false);
        const extractedMidi = extractStrudelMidiNotes(trimmed, timeSignature);
        if (extractedMidi.length > 0) {
          useDawStore.setState((s) => ({
            tracks: s.tracks.map((t) =>
              t.id === target.id
                ? {
                    ...t,
                    midiNotes: extractedMidi,
                    pianoRollNotes: extractedMidi,
                  }
                : t,
            ),
          }));
        }
        const frozenClip = useDawStore
          .getState()
          .tracks.find((t) => t.id === target.id)
          ?.clips?.[0];
        const durTxt = frozenClip ? `${frozenClip.duration.toFixed(1)}s` : 'clip';
        const midiTxt = extractedMidi.length > 0 ? ` · ${extractedMidi.length} MIDI notes` : '';
        appendLog('ok', `Frozen pattern clip (${durTxt}${midiTxt})`);
        toast.success(`Frozen "${target.name}" onto timeline clip${midiTxt}`);
      } else {
        toast.info('No pattern events to freeze');
      }
    } catch (err) {
      const msg = sanitizeUiError(err, 'Pattern freeze failed');
      appendLog('err', msg);
      toast.error(msg);
    } finally {
      setIsFreezing(false);
    }
  };

  const extractMacroVal = (method: MacroMethod, fallback: number): number =>
    readModifier(code, method, fallback);

  const currentRateVal = (() => {
    const fast = readModifier(code, 'fast', 1);
    const slow = readModifier(code, 'slow', 1);
    return slow > 0 ? Math.max(0.25, Math.min(4, fast / slow)) : fast;
  })();

  const applyMacroModifier = (method: 'fast' | 'lpf' | 'room' | 'delay', value: number) => {
    const base = method === 'fast' ? removeModifier(code, 'slow') : code;
    const nextCode =
      method === 'fast' && Math.abs(value - 1) < 0.01
        ? removeModifier(base, 'fast')
        : setModifier(base, method, value, starters[0].code);
    setCode(nextCode);
    const target = ensureCodeTrack();
    if (patternTrack) scheduleCodeSync(target.id, nextCode);
    else flushPendingCodeSync(target.id, nextCode);
  };

  const applyQuickChip = (chip: (typeof QUICK_CHIPS)[number]) => {
    const nextCode = chip.apply(code);
    setCode(nextCode);
    void handleEvaluate(nextCode);
  };

  const handleInsertDrumVoice = (canonicalVoice: string) => {
    if (!canonicalVoice) return;
    const nextCode = insertDrumVoiceToken(code, canonicalVoice);
    setCode(nextCode);
    void handleEvaluate(nextCode);
  };

  const handleAddNewCodeTrack = () => {
    const created = addInstrumentTrack('pattern');
    setSelectedTrackId(created.id);
    setCode('');
    setIsModalOpen(true);
    toast.success(`Created ${created.name} track`);
  };

  const resolvedRefTrack =
    refTrackId !== 'auto'
      ? audioTracks.find((t) => t.id === refTrackId) || audioTracks[0]
      : audioTracks.find((t) => t.id === selectedTrackId && t.id !== 'master') ||
        audioTracks.find((t) => t.id === 'master') ||
        audioTracks[0];

  const handleAiCompose = async () => {
    const trimmed = aiPrompt.trim();
    if (!trimmed || isGenerating) return;
    if (!(await openGate({ steps: ['login', 'terms', 'funding'], action: 'studio' }))) return;

    setIsGenerating(true);
    const refLabel = resolvedRefTrack?.name || 'Master';
    appendLog('info', `Analyzing ${refLabel.toUpperCase()} context & composing: "${trimmed}"...`);

    try {
      const activeStems = tracks
        .filter((t) => t.id !== 'master' && t.id !== patternTrack?.id)
        .map((t) => t.name);
      const targetRefTrackId = resolvedRefTrack?.id || 'master';
      const musicalContext = await extractContext(
        useDawStore.getState(),
        (trackId, clipId) => dawEngine.getClipAudioBuffer(trackId, clipId),
        targetRefTrackId,
      );
      const trackPayload = tracks
        .filter((t) => t.id !== 'master')
        .map((t) => ({
          id: t.id,
          name: t.name,
          type: t.type,
          muted: t.muted,
          solo: t.solo,
        }));

      const payload: Record<string, unknown> = {
        songId: songId || undefined,
        prompt: trimmed,
        currentCode: code.trim() || undefined,
        bpm,
        keyScale: keyScale || undefined,
        stylePrompt: stylePrompt || undefined,
        timeSignature: Array.isArray(timeSignature)
          ? `${timeSignature[0]}/${timeSignature[1]}`
          : undefined,
        selectedTrack: refLabel,
        selection: selection ? { start: selection.start, end: selection.end } : undefined,
        playhead: useDawStore.getState().playhead,
        stems: activeStems.length ? activeStems : undefined,
        tracks: trackPayload,
        musicalContext,
        stream: true,
      };

      const paidReason = composeCredits
        ? `Add credits to compose (${composeCredits} CR)`
        : 'Add credits to compose';

      const finalCode = await runPaid(
        async () => {
          const res = await composePattern(payload);
          const contentType = res.headers.get('content-type') || '';
          let composed = '';

          if (res.status === 402 || !res.ok || contentType.includes('application/x-ndjson')) {
            await readNdjson<PatternStreamEvent>(res, (evt) => {
              if (evt.type === 'graph') {
                const layers =
                  Array.isArray(evt.targetLayers) && evt.targetLayers.length
                    ? evt.targetLayers.join(' + ')
                    : 'pattern';
                const style = evt.archetypeLabel ? ` (${evt.archetypeLabel})` : '';
                appendLog('info', `Composing ${layers}${style}...`);
              } else if (evt.type === 'status' && evt.step) {
                appendLog('info', evt.step);
              } else if (evt.type === 'reasoning' && evt.text) {
                appendLog('info', evt.text);
              } else if ((evt.type === 'code' || evt.type === 'done') && evt.code) {
                composed = evt.code;
                setCode(evt.code);
              } else if (evt.type === 'error') {
                throw new Error(evt.message || 'Pattern composer failed');
              }
            });
          } else {
            const data = (await res.json()) as { code?: string; error?: string };
            if (!data?.code) throw new Error(data?.error || 'Failed to generate pattern');
            composed = data.code;
            setCode(composed);
          }

          return composed;
        },
        { action: 'studio', reason: paidReason },
      );

      if (!finalCode) throw new Error('Failed to generate pattern');

      await handleEvaluate(finalCode);
      setAiPrompt('');
      toast.success('Pattern composed and synced to transport');
    } catch (err: unknown) {
      if (err instanceof UnpaidError) return;
      const msg = sanitizeUiError(err, 'Pattern generation failed');
      setHasError(true);
      appendLog('err', msg);
      toast.error(msg);
    } finally {
      setIsGenerating(false);
      void refreshSession().catch((err) => {
        console.warn('[Code] Session refresh failed:', err);
      });
      void refreshCredits().catch((err) => {
        console.warn('[Code] Credits refresh failed:', err);
      });
    }
  };

  const handleClear = () => {
    clearDraftPreview(DRAFT_CODE_PREVIEW_ID);
    setCode('');
    setIsRunning(false);
    setHasError(false);
    if (patternTrack) flushPendingCodeSync(patternTrack.id, '');
    appendLog('info', 'Buffer cleared');
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && e.shiftKey) {
      e.preventDefault();
      void handleEvaluate();
    }
  };

  const composeTooltipTitle = isGenerating
    ? 'Composing pattern...'
    : composeCredits
      ? `Compose with AI (${composeCredits} CR)`
      : 'Compose with AI';

  const composeAriaLabel = composeCredits
    ? `Compose pattern with AI (${composeCredits} credits)`
    : 'Compose pattern with AI';

  const handleTogglePlay = () => {
    if (isPlaying) {
      clearDraftPreview(DRAFT_CODE_PREVIEW_ID);
      dawEngine.pauseTransport();
      return;
    }
    if (code.trim()) {
      const res = previewCodeLayer({ trackId: patternTrack?.id, code, bpm });
      if (!res.ok) {
        setHasError(true);
        appendLog('err', res.error || 'Invalid pattern syntax');
        return;
      }
      setIsRunning(true);
      setHasError(false);
    }
    void dawEngine.startTransport(false);
  };

  const renderToolbar = (showStarters = false, inModal = false) => (
    <div className="strudel-toolbar daw-ui-toolbar">
      <div className="strudel-meta">
        {!inModal && (
          <LayerPreviewButton
            isPlaying={isPlaying}
            onToggle={handleTogglePlay}
            tooltip="Preview Live Pattern"
          />
        )}
        <SynthVersionPills
          track={patternTrack}
          variant="instrument"
          guideId="code.versions"
          label="Code"
        />
        <Badge variant={hasError || !livePreview.valid ? 'warning' : isRunning ? 'primary' : 'muted'}>
          {hasError || !livePreview.valid ? 'ERROR' : isRunning && isPlaying ? 'PLAYING' : 'READY'}
        </Badge>
        {showStarters && (
          <div data-guide="code.starters" className="strudel-starters-group">
            {starters.map((preset) => (
              <Tooltip
                key={preset.label}
                title={`Load & run ${preset.label}`}
                description={preset.desc}
              >
                <button
                  type="button"
                  className={`daw-ui-btn ${code.trim() === preset.code.trim() ? 'active' : ''}`}
                  onClick={() => {
                    setCode(preset.code);
                    void handleEvaluate(preset.code);
                  }}
                >
                  {preset.label}
                </button>
              </Tooltip>
            ))}
          </div>
        )}
      </div>

      <div className="strudel-controls-cluster">
        {inModal && (
          <Tooltip
            title="16-Voice Drum Kit"
            description="Insert any of the 16 drum kit voices into the pattern"
          >
            <Select value="" onValueChange={handleInsertDrumVoice}>
              <SelectTrigger
                className="toolbox-select-compact daw-ui-btn select-field-trigger"
                aria-label="Insert drum kit voice into pattern"
              >
                <span>+ 16-KIT</span>
                <ChevronDown size={11} aria-hidden="true" />
              </SelectTrigger>
              <SelectContent sheetTitle="16-VOICE DRUM KIT">
                {GM_DRUM_KIT.map((voice) => (
                  <SelectItem key={voice.canonical} value={voice.canonical}>
                    {String(voice.voiceId + 1).padStart(2, '0')} · {voice.canonical.toUpperCase()} ({voice.aliases[1] ?? voice.canonical})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Tooltip>
        )}

        {audioTracks.length > 0 && (
          <Tooltip
            title="Reference Track"
            description="Choose which track supplies harmonic and rhythmic context"
          >
            <Select value={refTrackId} onValueChange={setRefTrackId}>
              <SelectTrigger
                className="toolbox-select-compact daw-ui-btn strudel-ref-select select-field-trigger"
                data-guide="code.reference"
                aria-label="Reference track for live pattern context"
                disabled={isGenerating}
              >
                <span>
                  REF:{' '}
                  {refTrackId === 'auto'
                    ? 'AUTO'
                    : refTrackId === 'master'
                      ? 'MASTER'
                      : (audioTracks.find((t) => t.id === refTrackId)?.name || 'AUTO').toUpperCase()}
                </span>
                <ChevronDown size={11} aria-hidden="true" />
              </SelectTrigger>
              <SelectContent sheetTitle="REFERENCE TRACK">
                <SelectItem value="auto">REF: AUTO</SelectItem>
                {audioTracks.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    REF: {t.id === 'master' ? 'MASTER' : t.name.toUpperCase()}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Tooltip>
        )}

        <Tooltip
          title={isFrozen ? 'Unfreeze Pattern Track' : 'Freeze Pattern to Clip'}
          description={
            isFrozen
              ? 'Restore live pattern playback and active FX chain'
              : 'Render this live pattern into a timeline audio clip'
          }
        >
          <button
            type="button"
            className={`wb-btn-xs is-cyan ${isFrozen ? 'active' : ''}`}
            aria-pressed={isFrozen}
            disabled={isFreezing || (!isFrozen && (!code.trim() || !livePreview.valid))}
            onClick={() => void handleFreezePattern()}
          >
            <Snowflake size={11} />
            <span>
              {isFreezing
                ? isFrozen
                  ? 'UNFREEZING...'
                  : 'FREEZING...'
                : isFrozen
                  ? 'UNFREEZE'
                  : 'FREEZE'}
            </span>
          </button>
        </Tooltip>

        <Tooltip
          title="Run Pattern"
          description="Evaluate pattern and sync playback to the transport"
          shortcut="Shift+Enter"
        >
          <Button
            size="sm"
            variant="primary"
            data-guide="code.run"
            className="strudel-action-btn daw-ui-btn run"
            onClick={() => void handleEvaluate()}
          >
            <Play size={11} />
            <span className="daw-btn-label">RUN</span>
          </Button>
        </Tooltip>

        <Tooltip title="Clear Pattern" description="Empty the live pattern buffer">
          <Button
            size="sm"
            variant="ghost"
            className="strudel-action-btn daw-ui-btn danger"
            onClick={handleClear}
            aria-label="Clear pattern buffer"
          >
            <Trash2 size={11} />
          </Button>
        </Tooltip>

        {!isModalOpen && (
          <Tooltip title="Expand Pattern Editor" description="Open full pattern editor, 16-voice kit, presets, and AI composer">
            <Button
              size="sm"
              variant="ghost"
              className="strudel-action-btn daw-ui-btn"
              onClick={() => setIsModalOpen(true)}
              aria-label="Open full Pattern editor"
            >
              <Maximize2 size={11} />
            </Button>
          </Tooltip>
        )}
      </div>
    </div>
  );

  const previewSummaryTag = livePreview.valid
    ? [
        `${livePreview.events.length} EV`,
        `${livePreview.cycles}C`,
        livePreview.layers > 1 ? `${livePreview.layers}L` : '',
        livePreview.drumVoices > 0 ? `${livePreview.drumVoices}D` : '',
        livePreview.isReversed ? 'REV' : '',
        livePreview.isStereo ? 'L/R' : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : 'SYNTAX ERR';

  const renderTransformsStrip = () => (
    <div className="wb-code-transforms">
      <div className="wb-pill-strip">
        <span className="wb-muted-tag">FX</span>
        {QUICK_CHIPS.map((tr) => {
          const activeMod =
            tr.id === 'prob'
              ? code.includes('?') || findModifierCalls(code, 'degrade').length > 0
              : tr.id === 'revSpeed'
                ? readModifier(code, 'speed', 1) < 0
                : Boolean(tr.method && findModifierCalls(code, tr.method).length > 0);
          return (
            <Tooltip key={tr.id} title={`Toggle ${tr.label}`} description={tr.desc}>
              <button
                type="button"
                className={`wb-preset-pill ${activeMod ? 'active' : ''}`}
                onClick={() => applyQuickChip(tr)}
              >
                {tr.label}
              </button>
            </Tooltip>
          );
        })}
      </div>

      {/* Live Pattern Event Preview Strip */}
      <Tooltip
        title={livePreview.valid ? 'Live Pattern Timeline' : 'Pattern Syntax Error'}
        description={
          livePreview.valid
            ? 'Cycle 1 event map (green = drums, cyan = notes, amber = reverse)'
            : livePreview.error || 'Check brackets and quotes'
        }
      >
        <div className="wb-code-preview-strip" aria-label="Live pattern preview">
          <span className={`wb-muted-tag ${!livePreview.valid ? 'is-err' : ''}`}>
            {previewSummaryTag}
          </span>
          {livePreview.events.length > 0 && (
            <div className="wb-code-preview-track">
              {livePreview.events.map((ev, idx) => {
                const dotBg = ev.reversed
                  ? 'var(--amber)'
                  : ev.type === 'note'
                    ? 'var(--accent)'
                    : 'var(--primary)';
                const topPos =
                  ev.pan !== undefined && ev.pan < -0.1
                    ? '1px'
                    : ev.pan !== undefined && ev.pan > 0.1
                      ? '5px'
                      : '1px';
                const heightVal =
                  ev.pan !== undefined && Math.abs(ev.pan) > 0.1 ? '4px' : 'calc(100% - 2px)';
                return (
                  <span
                    key={`${ev.value}-${ev.voiceId ?? 0}-${idx}`}
                    className="wb-code-preview-dot"
                    style={{
                      left: `${Math.max(0, Math.min(96, ev.time * 100))}%`,
                      width: `${Math.max(3, Math.min(28, ev.duration * 95))}%`,
                      top: topPos,
                      bottom: 'auto',
                      height: heightVal,
                      background: dotBg,
                    }}
                  />
                );
              })}
            </div>
          )}
        </div>
      </Tooltip>
    </div>
  );

  const renderSplitWorkspace = (inModal = false) => {
    const minLines = inModal ? 6 : 4;
    const currentLineCount = Math.max(minLines, code.split('\n').length);

    return (
      <div
        className="strudel-split-workspace"
        data-focus={focusPane}
        data-modal={inModal ? 'true' : 'false'}
      >
        <div className="strudel-code-pane" onClick={() => setFocusPane('code')}>
          <div className="strudel-editor-box">
            <div className="strudel-gutter">
              {Array.from({ length: currentLineCount }).map((_, i) => (
                <div key={i} className="strudel-line-num">
                  {i + 1}
                </div>
              ))}
            </div>

            <textarea
              ref={inModal ? textareaRef : undefined}
              value={code}
              onFocus={() => setFocusPane('code')}
              onChange={(e) => {
                const nextVal = e.target.value;
                setCode(nextVal);
                if (patternTrack) {
                  scheduleCodeSync(patternTrack.id, nextVal);
                } else if (nextVal.trim().length > 0) {
                  const target = ensureCodeTrack();
                  flushPendingCodeSync(target.id, nextVal);
                }
              }}
              onKeyDown={handleKeyDown}
              placeholder="// stack(s('bd*4, [~ sd]*2, ch*8'), note('c3 eb3 g3 bb3').jux(rev))"
              className="strudel-textarea"
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              autoFocus={inModal}
            />
          </div>
        </div>

        <div className="strudel-prompt-pane" onClick={() => setFocusPane('prompt')}>
          <div className="strudel-prompt-header">
            <span className="strudel-prompt-title">
              <Sparkles size={12} aria-hidden="true" />
              <span>AI COMPOSER</span>
            </span>
            <div className="strudel-prompt-header-meta">
              {composeCredits ? (
                <span className="strudel-prompt-credits">{composeCredits} CR</span>
              ) : null}
              <Tooltip title={composeTooltipTitle}>
                <Button
                  size="sm"
                  variant="primary"
                  className="strudel-action-btn strudel-compose-btn daw-ui-btn"
                  onClick={() => void handleAiCompose()}
                  disabled={isGenerating || !aiPrompt.trim()}
                  aria-label={composeAriaLabel}
                >
                  <Sparkles size={12} aria-hidden="true" />
                  <span>{isGenerating ? 'COMPOSING…' : 'COMPOSE'}</span>
                </Button>
              </Tooltip>
            </div>
          </div>
          <div
            className="strudel-prompt-box-wrap"
            data-expanded={focusPane === 'prompt' ? 'true' : 'false'}
          >
            <textarea
              data-guide="code.ai-prompt"
              className="toolbox-text-input strudel-prompt-textarea"
              rows={inModal ? 4 : 2}
              value={aiPrompt}
              onFocus={() => setFocusPane('prompt')}
              onChange={(e) => setAiPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleAiCompose();
                }
              }}
              placeholder="Describe a beat, bassline, chords, or transformation..."
              aria-label="AI Composer prompt"
              disabled={isGenerating}
            />
          </div>
        </div>
      </div>
    );
  };

  const renderModal = () => (
    <Modal
      guideOwner="code"
      guideAnchor="code.repl"
      isOpen={isModalOpen && active}
      onClose={() => setIsModalOpen(false)}
      title={`PATTERN • ${(patternTrack?.name || 'PATTERN').toUpperCase()}`}
      headerMeta={
        <div className="wb-pill-strip">
          {patternTrack && (
            <InstrumentInstanceSwitcher
              activeTrackId={patternTrack.id}
              onSelectInstance={(inst) => {
                if (!isPatternTrack(inst)) {
                  setIsModalOpen(false);
                }
              }}
            />
          )}
          <InstrumentPlayButton
            isPlaying={isPlaying}
            onToggle={handleTogglePlay}
            shortcut="Shift+Enter"
          />
        </div>
      }
      size="lg"
    >
      <div className="daw-instrument-modal-body">
        <InstrumentModalTabs active="pattern" />
        {renderToolbar(true, true)}
        {renderTransformsStrip()}

        <div data-guide="code.macros" className="strudel-macro-row">
          <Slider label="RATE" min={0.25} max={4} step={0.25} value={currentRateVal} defaultValue={1} onChange={(val) => applyMacroModifier('fast', val)} unit="x" />
          <Slider label="LPF" min={100} max={12000} step={100} value={extractMacroVal('lpf', 4200)} defaultValue={4200} onChange={(val) => applyMacroModifier('lpf', val)} unit="Hz" />
          <Slider label="REVERB" min={0} max={1} step={0.05} value={extractMacroVal('room', 0.2)} defaultValue={0.2} onChange={(val) => applyMacroModifier('room', val)} formatValue={formatPercent} />
          <Slider label="DELAY" min={0} max={0.9} step={0.05} value={extractMacroVal('delay', 0.15)} defaultValue={0.15} onChange={(val) => applyMacroModifier('delay', val)} formatValue={formatPercent} />
        </div>

        {renderSplitWorkspace(true)}

        <div data-guide="code.log" role="log" aria-label="Pattern log" className="strudel-console">
          <div className="strudel-console-header">
            <span className="strudel-console-title">LOG</span>
          </div>
          <div className="strudel-console-body">
            {consoleLogs.slice(-4).map((entry, idx) => (
              <div
                key={idx}
                className={`strudel-log-line ${entry.level === 'err' ? 'err' : entry.level === 'ok' ? 'ok' : ''}`}
              >
                [{entry.time}] {entry.text}
              </div>
            ))}
          </div>
        </div>
      </div>
    </Modal>
  );

  if (!patternTrack) {
    return (
      <div className="strudel-wrap wb-inst-item">
        <EmptyInstrumentCard
          classPrefix="strudel"
          icon={<Terminal size={16} />}
          title="Pattern"
          description="Create a live pattern track to write or prompt synth & drum code."
          fullLabel="CREATE PATTERN TRACK"
          shortLabel="CREATE"
          guideId="code.create"
          onCreate={() => setIsModalOpen(true)}
        />
        {renderModal()}
      </div>
    );
  }

  const codePreview = code.trim()
    ? code
        .trim()
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .join(' ')
        .slice(0, 68)
    : `Ready · ${bpm} BPM`;
  return (
    <div className="strudel-wrap wb-inst-item">
      <ActiveInstrumentRow
        classPrefix="strudel"
        icon={<Terminal size={16} />}
        title={patternTrack.name || 'Pattern'}
        summary={codePreview}
        ctaFull="OPEN PATTERN"
        ctaShort="OPEN"
        versionPills={
          <SynthVersionPills
            track={patternTrack}
            variant="instrument"
            guideId="code.versions"
            label="Pattern"
          />
        }
        previewAction={
          <div className="wb-pill-strip">
            <Tooltip title="Add Another Pattern Track" description="Create an independent Pattern track instance">
              <button
                type="button"
                className="wb-btn-xs"
                aria-label="New Pattern track"
                onClick={handleAddNewCodeTrack}
              >
                <Plus size={10} />
              </button>
            </Tooltip>
            <LayerPreviewButton
              isPlaying={isPlaying}
              onToggle={handleTogglePlay}
              compact
              tooltip="Preview Live Code"
            />
          </div>
        }
        onOpen={() => setIsModalOpen(true)}
      />
      {renderModal()}
    </div>
  );
};

export const Code = Strudel;
