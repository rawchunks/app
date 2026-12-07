import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Maximize2,
  Play,
  Sparkles,
  Terminal,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { useDawStore } from '@/lib/daw/store';
import type { DAWTrack } from '@/lib/daw/types';
import { dawEngine } from '@/lib/daw/engine';
import { extractContext } from '@/lib/daw/context';
import { getScaleAndChordReference, validateStrudelPattern } from '@/lib/daw/strudel/parse';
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
  InstrumentPlayButton,
  SynthVersionPills,
  useInstrumentModal,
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

interface StrudelStreamEvent {
  type?: string;
  targetLayers?: string[];
  archetypeLabel?: string;
  step?: string;
  text?: string;
  code?: string;
  message?: string;
}

const BASE_STARTERS: ReadonlyArray<{ label: string; code: string }> = [
  { label: 'TECHNO', code: "s('bd*4, [~ cp]*2, [~ hh]*4').lpf(4200)" },
  { label: 'BREAKS', code: "s('<[bd [~ bd] sd [bd ~]] [bd [sd bd] [~ bd] sd]>, hh*8').room(0.25)" },
  { label: 'ACID', code: "note('<[c2 [c2 g2] eb2 [f2 bb1]] [ab1 [ab1 eb2] f2 [g2 d2]]>').s('sawtooth').lpf(900).delay(0.2)" },
  { label: 'HOUSE', code: "stack(s('bd*4, [~ cp]*2, [~ hh]*4'), note('<c2 eb2 f2 g2>*2').s('sawtooth').lpf(720))" },
  { label: 'AMBIENT', code: "note('<[c4 eb4 g4 bb4] [ab3 c4 eb4 g4]>').s('supersaw').slow(2).lpf(1800).room(0.75).delay(0.35)" },
];

const QUICK_TRANSFORMS: ReadonlyArray<{
  id: string;
  label: string;
  method: MacroMethod;
  apply: (code: string) => string;
}> = [
  {
    id: 'fast2',
    label: '.fast(2)',
    method: 'fast',
    apply: (src) => setModifier(removeModifier(src, 'slow'), 'fast', 2, BASE_STARTERS[0].code),
  },
  {
    id: 'slow2',
    label: '.slow(2)',
    method: 'slow',
    apply: (src) => setModifier(removeModifier(src, 'fast'), 'slow', 2, BASE_STARTERS[0].code),
  },
  {
    id: 'rev',
    label: '.rev()',
    method: 'rev',
    apply: (src) => {
      const base = src.trim() || BASE_STARTERS[0].code;
      return findModifierCalls(base, 'rev').length > 0 ? removeModifier(base, 'rev') : `${base}.rev()`;
    },
  },
  {
    id: 'jux',
    label: '.jux(rev)',
    method: 'jux',
    apply: (src) => {
      const base = src.trim() || BASE_STARTERS[0].code;
      return findModifierCalls(base, 'jux').length > 0 ? removeModifier(base, 'jux') : `${base}.jux(rev)`;
    },
  },
  {
    id: 'degrade',
    label: '.degrade()',
    method: 'degrade',
    apply: (src) => {
      const base = src.trim() || BASE_STARTERS[0].code;
      return findModifierCalls(base, 'degrade').length > 0
        ? removeModifier(base, 'degrade')
        : `${base}.degrade()`;
    },
  },
];

const formatPercent = (val: number) => `${Math.round(val * 100)}%`;

export const Strudel: React.FC<StrudelProps> = ({ track, active = true }) => {
  const { refreshSession, refreshCredits } = useSession();
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const addTrack = useDawStore((s) => s.addTrack);
  const updateStrudelCode = useDawStore((s) => s.updateStrudelCode);
  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const songId = useDawStore((s) => s.songId);
  const keyScale = useDawStore((s) => s.songScore?.key || s.keyScale);
  const stylePrompt = useDawStore((s) => s.stylePrompt);
  const selection = useDawStore((s) => s.selection);

  const strudelTrack =
    (track && track.type === 'strudel' ? track : null) ||
    tracks.find((t) => t.id === selectedTrackId && t.type === 'strudel') ||
    tracks.find((t) => t.type === 'strudel');

  const starters = useMemo(() => {
    const chordRef = getScaleAndChordReference(keyScale || 'C minor');
    const prog = chordRef.defaultProgression.join(' ');
    return [
      ...BASE_STARTERS,
      {
        label: 'CHORDS',
        code: `note('<${prog}>').s('rhodes').room(0.4).delay(0.2)`,
      },
    ];
  }, [keyScale]);

  const ensureCodeTrack = () => strudelTrack ?? addTrack('strudel', 'Code', { openModal: false });

  const audioTracks = tracks.filter(
    (t) => t.type !== 'strudel' && t.type !== 'pianoroll' && t.type !== 'sequencer',
  );

  const composeCredits = useMemo(() => {
    const cached = readTimed<Options>('music:options')?.data;
    const task = cached?.editing?.tasks?.find((t) => t.id === 'strudel' || t.id === 'code');
    return typeof task?.credits === 'number' && task.credits > 0 ? task.credits : null;
  }, []);

  const [code, setCode] = useState<string>(strudelTrack?.strudelCode || '');
  const [aiPrompt, setAiPrompt] = useState<string>('');
  const [refTrackId, setRefTrackId] = useState<string>('auto');
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [consoleLogs, setConsoleLogs] = useState<ConsoleEntry[]>(() => [
    { time: new Date().toLocaleTimeString(), level: 'info', text: `READY • BPM: ${bpm}` },
  ]);
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [hasError, setHasError] = useState<boolean>(false);
  const [focusPane, setFocusPane] = useState<'code' | 'prompt'>('code');

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const codeSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { isModalOpen, setIsModalOpen } = useInstrumentModal({
    tool: 'strudel',
    ownerId: 'code',
    trackId: strudelTrack?.id,
    active,
    createGuideTarget: 'code.create',
    createDescription: 'Create a Code track to write a pattern.',
    modalStepIds: ['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7'],
    focusForStep: (step) => (step.id === 'N1' ? 'textarea' : undefined),
    onGuideStep: (step) => {
      if (step.id === 'N4') setFocusPane('prompt');
    },
  });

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

  useEffect(() => {
    if (!strudelTrack || strudelTrack.strudelCode === undefined) return;
    if (!codeSyncTimerRef.current && strudelTrack.strudelCode !== code) {
      setCode(strudelTrack.strudelCode);
    }
  }, [strudelTrack?.id, strudelTrack?.activeVersionId, strudelTrack?.strudelCode]);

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
      const target = ensureCodeTrack();
      flushPendingCodeSync(target.id, targetCode);
      if (!isPlaying) {
        await dawEngine.startTransport();
      }
      dawEngine.scheduleStrudel(target.id, targetCode, bpm);
      setIsRunning(true);
      setHasError(false);
      appendLog('ok', `Pattern compiled & synced to ${bpm} BPM`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Syntax or evaluation error';
      setHasError(true);
      appendLog('err', msg);
    }
  };

  const extractMacroVal = (method: MacroMethod, fallback: number): number =>
    readModifier(code, method, fallback);

  const applyMacroModifier = (method: 'fast' | 'lpf' | 'room' | 'delay', value: number) => {
    const nextCode = setModifier(code, method, value, starters[0].code);
    setCode(nextCode);
    const target = ensureCodeTrack();
    if (strudelTrack) scheduleCodeSync(target.id, nextCode);
    else flushPendingCodeSync(target.id, nextCode);
  };

  const applyQuickTransform = (transform: (typeof QUICK_TRANSFORMS)[number]) => {
    const nextCode = transform.apply(code);
    setCode(nextCode);
    void handleEvaluate(nextCode);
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
        .filter((t) => t.id !== 'master' && t.id !== strudelTrack?.id)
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
        ? `Add credits or start a session to compose (${composeCredits} CR)`
        : 'Add credits or start a session to compose';

      const finalCode = await runPaid(
        async () => {
          const res = await composePattern(payload);
          const contentType = res.headers.get('content-type') || '';
          let composed = '';

          if (res.status === 402 || !res.ok || contentType.includes('application/x-ndjson')) {
            await readNdjson<StrudelStreamEvent>(res, (evt) => {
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
      const msg = err instanceof Error ? err.message : 'Pattern generation failed';
      setHasError(true);
      appendLog('err', msg);
      toast.error(msg);
    } finally {
      setIsGenerating(false);
      void refreshSession().catch(() => {});
      void refreshCredits().catch(() => {});
    }
  };

  const handleClear = () => {
    setCode('');
    if (strudelTrack) flushPendingCodeSync(strudelTrack.id, '');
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
      const res = previewCodeLayer({ trackId: strudelTrack?.id, code, bpm });
      if (!res.ok) {
        setHasError(true);
        appendLog('err', res.error || 'Invalid pattern syntax');
        return;
      }
      setIsRunning(true);
      setHasError(false);
    } else {
      void dawEngine.init().catch(() => {});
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
            tooltip="Preview layer"
          />
        )}
        <SynthVersionPills
          track={strudelTrack}
          variant="instrument"
          guideId="code.versions"
          label="Code"
        />
        <Badge variant={hasError ? 'warning' : isRunning ? 'primary' : 'muted'}>
          {hasError ? 'ERROR' : isRunning && isPlaying ? 'PLAYING' : 'READY'}
        </Badge>
        {showStarters && (
          <div data-guide="code.starters" className="strudel-starters-group">
            {starters.map((preset) => (
              <Tooltip key={preset.label} title={`Load & evaluate ${preset.label}`}>
                <button
                  type="button"
                  className="daw-ui-btn"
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
        {audioTracks.length > 0 && (
          <Select value={refTrackId} onValueChange={setRefTrackId}>
            <SelectTrigger
              className="toolbox-select-compact daw-ui-btn strudel-ref-select select-field-trigger"
              data-guide="code.reference"
              aria-label="Reference track for live code context"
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
        )}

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

        <Button
          size="sm"
          variant="ghost"
          className="strudel-action-btn daw-ui-btn danger"
          onClick={handleClear}
          aria-label="Clear code buffer"
        >
          <Trash2 size={11} />
        </Button>

        {!isModalOpen && (
          <Button
            size="sm"
            variant="ghost"
            className="strudel-action-btn daw-ui-btn"
            onClick={() => setIsModalOpen(true)}
            aria-label="Open full pattern code editor"
          >
            <Maximize2 size={11} />
          </Button>
        )}
      </div>
    </div>
  );

  const renderTransformsStrip = () => (
    <div className="wb-code-transforms">
      <span className="wb-muted-tag">TRANSFORMS</span>
      <div className="wb-pill-strip">
        {QUICK_TRANSFORMS.map((tr) => {
          const activeMod = findModifierCalls(code, tr.method).length > 0;
          return (
            <button
              key={tr.id}
              type="button"
              className={`wb-preset-pill ${activeMod ? 'active' : ''}`}
              onClick={() => applyQuickTransform(tr)}
            >
              {tr.label}
            </button>
          );
        })}
      </div>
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
                if (strudelTrack) {
                  scheduleCodeSync(strudelTrack.id, nextVal);
                } else if (nextVal.trim().length > 0) {
                  const target = ensureCodeTrack();
                  flushPendingCodeSync(target.id, nextVal);
                }
              }}
              onKeyDown={handleKeyDown}
              placeholder="// s('bd*2 [~ sd] hh*4').fast(2)"
              className="strudel-textarea"
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              autoFocus={inModal}
            />
          </div>
        </div>

        <div className="strudel-prompt-pane">
          <div
            className="strudel-prompt-box-wrap"
            data-expanded={focusPane === 'prompt' ? 'true' : 'false'}
          >
            <textarea
              data-guide="code.ai-prompt"
              className="toolbox-text-input strudel-prompt-textarea"
              rows={2}
              value={aiPrompt}
              onChange={(e) => setAiPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleAiCompose();
                }
              }}
              placeholder="Prompt pattern or transformation..."
              aria-label="Pattern code prompt"
              disabled={isGenerating}
            />
          </div>

          <Tooltip title={composeTooltipTitle}>
            <Button
              size="sm"
              variant="secondary"
              className="strudel-action-btn strudel-sparkle-btn daw-ui-btn"
              onClick={() => void handleAiCompose()}
              disabled={isGenerating || !aiPrompt.trim()}
              aria-label={composeAriaLabel}
            >
              <Sparkles size={13} />
            </Button>
          </Tooltip>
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
      title={`PATTERN CODE • ${(strudelTrack?.name || 'CODE').toUpperCase()}`}
      headerMeta={
        <InstrumentPlayButton
          isPlaying={isPlaying}
          onToggle={handleTogglePlay}
          shortcut="Shift+Enter"
        />
      }
      size="lg"
    >
      <div className="daw-instrument-modal-body">
        {renderToolbar(true, true)}
        {renderTransformsStrip()}

        <div data-guide="code.macros" className="strudel-macro-row">
          <Slider label="SPEED" min={0.25} max={4} step={0.25} value={extractMacroVal('fast', 1)} defaultValue={1} onChange={(val) => applyMacroModifier('fast', val)} unit="x" />
          <Slider label="LPF" min={100} max={12000} step={100} value={extractMacroVal('lpf', 4200)} defaultValue={4200} onChange={(val) => applyMacroModifier('lpf', val)} unit="Hz" />
          <Slider label="REVERB" min={0} max={1} step={0.05} value={extractMacroVal('room', 0.2)} defaultValue={0.2} onChange={(val) => applyMacroModifier('room', val)} formatValue={formatPercent} />
          <Slider label="DELAY" min={0} max={0.9} step={0.05} value={extractMacroVal('delay', 0.15)} defaultValue={0.15} onChange={(val) => applyMacroModifier('delay', val)} formatValue={formatPercent} />
        </div>

        {renderSplitWorkspace(true)}

        <div data-guide="code.log" role="log" aria-label="Composer log" className="strudel-console">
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

  if (!strudelTrack) {
    return (
      <div className="strudel-wrap wb-inst-item">
        <EmptyInstrumentCard
          classPrefix="strudel"
          icon={<Terminal size={16} />}
          title="Code"
          description="Create a live pattern track to write or prompt synth & drum code."
          fullLabel="CREATE CODE TRACK"
          shortLabel="CREATE"
          guideId="code.create"
          onCreate={() => setIsModalOpen(true)}
        />
        {renderModal()}
      </div>
    );
  }

  const codePreview = code.trim()
    ? code.trim().replace(/\s+/g, ' ').slice(0, 68)
    : `Ready · ${bpm} BPM`;
  return (
    <div className="strudel-wrap wb-launcher-item">
      <ActiveInstrumentRow
        classPrefix="strudel"
        icon={<Terminal size={16} />}
        title="Code"
        summary={codePreview}
        ctaFull="OPEN CODE"
        ctaShort="OPEN"
        versionPills={
          <SynthVersionPills
            track={strudelTrack}
            variant="instrument"
            guideId="code.versions"
            label="Code"
          />
        }
        previewAction={
          <LayerPreviewButton
            isPlaying={isPlaying}
            onToggle={handleTogglePlay}
            compact
            tooltip="Preview Code layer"
          />
        }
        onOpen={() => setIsModalOpen(true)}
      />
      {renderModal()}
    </div>
  );
};

export const Code = Strudel;
