import { useGuideOwner } from '../guide/owners';
import React, { useState, useEffect, useRef } from 'react';
import { toast } from 'sonner';
import { useDawStore, DAWTrack } from '../../lib/daw/store';
import { dawEngine } from '../../lib/daw/engine';
import { extractMusicalContext } from '../../lib/daw/context';
import { validateStrudelPattern } from '../../lib/daw/strudel';
import { api } from '../../lib/api';
import { openGate } from '../../lib/gate';
import { useSession } from '../../hooks/use-session';
import { Button } from '../button';
import { Badge } from '../badge';
import { Modal } from '../modal';
import { Slider } from '../slider';
import { Tooltip } from './tooltip';
import { Select, SelectContent, SelectItem, SelectTrigger } from '../ui/select';
import { Terminal, Play, Trash2, Plus, Maximize2, Sparkles, ChevronDown } from 'lucide-react';

interface StrudelProps {
  active?: boolean;
  track?: DAWTrack;
}

const STRUDEL_STARTERS: { label: string; code: string }[] = [
  { label: 'TECHNO', code: "s('bd*4, [~ cp]*2, [~ hh]*4').lpf(4200)" },
  { label: 'BREAKS', code: "s('<[bd [~ bd] sd [bd ~]] [bd [sd bd] [~ bd] sd]>, hh*8').room(0.25)" },
  { label: 'ACID', code: "note('<[c2 [c2 g2] eb2 [f2 bb1]] [ab1 [ab1 eb2] f2 [g2 d2]]>').s('sawtooth').lpf(900).delay(0.2)" },
];

export const Strudel: React.FC<StrudelProps> = ({ track, active = true }) => {
  const { refreshSession, refreshCredits } = useSession();
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const addTrack = useDawStore((s) => s.addTrack);
  const updateStrudelCode = useDawStore((s) => s.updateStrudelCode);
  const addSynthVersion = useDawStore((s) => s.addSynthVersion);
  const selectSynthVersion = useDawStore((s) => s.selectSynthVersion);
  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const songId = useDawStore((s) => s.songId);
  const keyScale = useDawStore((s) => s.keyScale);
  const stylePrompt = useDawStore((s) => s.stylePrompt);
  const selection = useDawStore((s) => s.selection);
  const pendingModalTrackId = useDawStore((s) => s.pendingModalTrackId);
  const clearPendingModalTrackId = useDawStore((s) => s.clearPendingModalTrackId);
  const pendingModalTool = useDawStore((s) => s.pendingModalTool);
  const clearPendingModalTool = useDawStore((s) => s.clearPendingModalTool);

  const strudelTrack =
    (track && track.type === 'strudel' ? track : null) ||
    tracks.find((t) => t.id === selectedTrackId && t.type === 'strudel') ||
    tracks.find((t) => t.type === 'strudel');

  const ensureCodeTrack = () => strudelTrack ?? addTrack('strudel', 'Code', { openModal: false });

  const audioTracks = tracks.filter(
    (t) => t.type !== 'strudel' && t.type !== 'pianoroll' && t.type !== 'sequencer'
  );

  const [code, setCode] = useState<string>(strudelTrack?.strudelCode || '');
  const [aiPrompt, setAiPrompt] = useState<string>('');
  const [refTrackId, setRefTrackId] = useState<string>('auto');
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [consoleLogs, setConsoleLogs] = useState<string[]>([
    `[${new Date().toLocaleTimeString()}] READY • BPM: ${bpm}`,
  ]);
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [hasError, setHasError] = useState<boolean>(false);
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
  const [focusPane, setFocusPane] = useState<'code' | 'prompt'>('code');

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const codeSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPushedCodeRef = useRef<string | undefined>(strudelTrack?.strudelCode);

  const flushPendingCodeSync = (trackId: string, nextCode: string) => {
    if (codeSyncTimerRef.current) {
      clearTimeout(codeSyncTimerRef.current);
      codeSyncTimerRef.current = null;
    }
    lastPushedCodeRef.current = nextCode;
    updateStrudelCode(trackId, nextCode);
  };

  const scheduleCodeSync = (trackId: string, nextCode: string) => {
    lastPushedCodeRef.current = nextCode;
    if (codeSyncTimerRef.current) {
      clearTimeout(codeSyncTimerRef.current);
    }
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
    };
  }, []);

  useEffect(() => {
    if (pendingModalTool === 'strudel') {
      setIsModalOpen(true);
      clearPendingModalTool();
    } else if (strudelTrack && pendingModalTrackId === strudelTrack.id) {
      setIsModalOpen(true);
      clearPendingModalTrackId();
    }
  }, [strudelTrack?.id, pendingModalTrackId, clearPendingModalTrackId, pendingModalTool, clearPendingModalTool]);

  useEffect(() => {
    if (!strudelTrack || strudelTrack.strudelCode === undefined) return;
    if (!codeSyncTimerRef.current && strudelTrack.strudelCode !== code) {
      lastPushedCodeRef.current = strudelTrack.strudelCode;
      setCode(strudelTrack.strudelCode);
    }
  }, [strudelTrack?.id, strudelTrack?.activeVersionId, strudelTrack?.strudelCode]);

  const guideTrackRef = useRef(strudelTrack?.id); guideTrackRef.current = strudelTrack?.id;
  const guideOpenRef = useRef(isModalOpen); guideOpenRef.current = isModalOpen;
  useGuideOwner({
    id: 'code', scope: useDawStore.getState().songId ?? 'loading', handles: step => active && step.owner === 'code', prepare: ({ step, bind }) => {
      if (!strudelTrack) return { retry: () => !!guideTrackRef.current, target: 'code.create', description: 'Create a Code track to write a pattern.' };
      const lane = bind('code-lane', strudelTrack.id);
      if (lane !== strudelTrack.id) return { unavailable: 'The selected lane changed. Reopen this guide from the lane you want.' };
      const wasOpen = bind('code-was-open', isModalOpen ? 'yes' : 'no');
      const wantsOpen = ["N1", "N2", "N3", "N4", "N5", "N6", "N7"].includes(step.id);
      setIsModalOpen(wantsOpen);
      if (step.id === 'N4') setFocusPane('prompt');
      return {
        leave: next => { if (next?.owner === 'code') return; if (wasOpen === 'no' && guideOpenRef.current === wantsOpen) setIsModalOpen(false); },
        focus: step.id === 'N1' ? 'textarea' : undefined
      };
    }
  });

  const handleEvaluate = async (overrideCode?: string) => {
    const targetCode = overrideCode !== undefined ? overrideCode : code;
    if (!targetCode.trim()) {
      setConsoleLogs((prev) => [
        ...prev.slice(-20),
        `[${new Date().toLocaleTimeString()}] [WARN] Buffer is empty. Enter a pattern statement.`,
      ]);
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
      setConsoleLogs((prev) => [
        ...prev.slice(-20),
        `[${new Date().toLocaleTimeString()}] [OK] Pattern compiled & synced to ${bpm} BPM`,
      ]);
    } catch (err: any) {
      setHasError(true);
      setConsoleLogs((prev) => [
        ...prev.slice(-20),
        `[${new Date().toLocaleTimeString()}] [ERR] ${err.message || 'Syntax or evaluation error'}`,
      ]);
    }
  };

  const extractMacroVal = (method: string, fallback: number): number => {
    const regex = new RegExp(`\\.${method}\\(\\s*([\\d.]+)\\s*\\)`);
    const match = code.match(regex);
    if (!match) return fallback;
    const parsed = parseFloat(match[1]);
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  const applyMacroModifier = (method: 'fast' | 'lpf' | 'room' | 'delay', value: number) => {
    const baseCode = code.trim() || STRUDEL_STARTERS[0].code;
    const regex = new RegExp(`\\.${method}\\(\\s*[\\d.]+\\s*\\)`);
    const formatted = Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/, '');
    const nextCode = regex.test(baseCode)
      ? baseCode.replace(regex, `.${method}(${formatted})`)
      : `${baseCode}.${method}(${formatted})`;
    setCode(nextCode);
    const target = ensureCodeTrack();
    if (strudelTrack) {
      scheduleCodeSync(target.id, nextCode);
    } else {
      flushPendingCodeSync(target.id, nextCode);
    }
  };

  const resolvedRefTrack =
    refTrackId !== 'auto'
      ? audioTracks.find((t) => t.id === refTrackId) || audioTracks[0]
      : audioTracks.find((t) => t.id === selectedTrackId && t.id !== 'master') ||
      audioTracks.find((t) => t.id === 'master') ||
      audioTracks[0];

  const handleAiCompose = async (retry = false) => {
    const trimmed = aiPrompt.trim();
    if (!trimmed || isGenerating) return;
    if (!await openGate({ steps: ['login', 'terms', 'funding'], action: 'studio' })) return;
    setIsGenerating(true);
    const refLabel = resolvedRefTrack?.name || 'Master';
    setConsoleLogs((prev) => [
      ...prev.slice(-20),
      `[${new Date().toLocaleTimeString()}] [AI] Analyzing ${refLabel.toUpperCase()} context & composing: "${trimmed}"...`,
    ]);
    try {
      const activeStems = tracks
        .filter((t) => t.id !== 'master' && t.id !== strudelTrack?.id)
        .map((t) => t.name);
      const targetRefTrackId = resolvedRefTrack?.id || 'master';
      const musicalContext = await extractMusicalContext(targetRefTrackId);
      const trackPayload = tracks
        .filter((t) => t.id !== 'master')
        .map((t) => ({
          id: t.id,
          name: t.name,
          type: t.type,
          muted: t.muted,
          solo: t.solo,
        }));
      const res = await api.fetch('/api/strudel', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/x-ndjson',
        },
        body: JSON.stringify({
          songId: songId || undefined,
          prompt: trimmed,
          currentCode: code.trim() || undefined,
          bpm,
          keyScale: keyScale || undefined,
          stylePrompt: stylePrompt || undefined,
          timeSignature: Array.isArray(timeSignature) ? `${timeSignature[0]}/${timeSignature[1]}` : undefined,
          selectedTrack: refLabel,
          selection: selection
            ? { start: selection.start, end: selection.end }
            : undefined,
          playhead: useDawStore.getState().playhead,
          stems: activeStems.length ? activeStems : undefined,
          tracks: trackPayload,
          musicalContext,
          stream: true,
        }),
      });

      if (!res.ok) {
        if (res.status === 402 && !retry) {
          setIsGenerating(false);
          const ready = await openGate({
            steps: ['terms', 'funding'],
            action: 'studio',
            reason: 'Add credits or start a session to compose (5 CR)',
            force: true,
          });
          if (ready) void handleAiCompose(true);
          return;
        }
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData?.error || `Failed to generate pattern (${res.status})`);
      }

      const contentType = res.headers.get('content-type') || '';
      let finalCode = '';

      if (contentType.includes('application/x-ndjson') && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        const processLine = (rawLine: string) => {
          const line = rawLine.trim();
          if (!line) return;
          let evt: any;
          try {
            evt = JSON.parse(line);
          } catch {
            return;
          }
          if (evt.type === 'graph') {
            const layers = Array.isArray(evt.targetLayers) && evt.targetLayers.length
              ? evt.targetLayers.join(' + ')
              : 'pattern';
            const style = evt.archetypeLabel ? ` (${evt.archetypeLabel})` : '';
            setConsoleLogs((prev) => [
              ...prev.slice(-20),
              `[${new Date().toLocaleTimeString()}] Composing ${layers}${style}...`,
            ]);
          } else if (evt.type === 'status' && evt.step) {
            setConsoleLogs((prev) => [
              ...prev.slice(-20),
              `[${new Date().toLocaleTimeString()}] ${evt.step}`,
            ]);
          } else if (evt.type === 'reasoning' && evt.text) {
            setConsoleLogs((prev) => [
              ...prev.slice(-20),
              `[${new Date().toLocaleTimeString()}] ${evt.text}`,
            ]);
          } else if (evt.type === 'code' && evt.code) {
            finalCode = evt.code;
            setCode(evt.code);
          } else if (evt.type === 'payment') {
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('rawchunks:session-payment', { detail: evt }));
            }
          } else if (evt.type === 'done' && evt.code) {
            finalCode = evt.code;
            setCode(evt.code);
          } else if (evt.type === 'error') {
            throw new Error(evt.message || 'Pattern composer failed');
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            processLine(line);
          }
        }
        if (buffer.trim()) {
          processLine(buffer);
        }
      } else {
        const data = await res.json();
        if (!data?.code) {
          throw new Error(data?.error || 'Failed to generate pattern');
        }
        finalCode = data.code;
        setCode(finalCode);
      }

      if (!finalCode) {
        throw new Error('Failed to generate pattern');
      }

      await handleEvaluate(finalCode);
      setAiPrompt('');
      toast.success('Pattern composed and synced to transport');
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : 'Pattern generation failed';
      setHasError(true);
      setConsoleLogs((prev) => [
        ...prev.slice(-20),
        `[${new Date().toLocaleTimeString()}] [ERR] ${msg}`,
      ]);
      toast.error(msg);
    } finally {
      setIsGenerating(false);
      void refreshSession().catch(() => { });
      void refreshCredits().catch(() => { });
    }
  };

  const handleClear = () => {
    setCode('');
    if (strudelTrack) {
      flushPendingCodeSync(strudelTrack.id, '');
    }
    setConsoleLogs((prev) => [
      ...prev.slice(-20),
      `[${new Date().toLocaleTimeString()}] [INFO] Buffer cleared`,
    ]);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && e.shiftKey) {
      e.preventDefault();
      void handleEvaluate();
    }
  };

  const versions = strudelTrack?.versions && strudelTrack.versions.length > 0
    ? strudelTrack.versions
    : [{ id: '1', number: 1, createdAt: 0 }];
  const activeVerId = strudelTrack?.activeVersionId || versions[versions.length - 1].id;

  const renderToolbar = (inModal = false) => (
    <div className="strudel-toolbar daw-ui-toolbar">
      <div className="strudel-meta">
        <div data-guide="code.versions" className="synth-version-pills">
          {versions.map((ver) => (
            <Tooltip key={ver.id} title={`Code Version #${ver.number}`}>
              <button
                type="button"
                className={`synth-ver-pill ${activeVerId === ver.id ? 'active' : ''}`}
                disabled={!strudelTrack}
                onClick={() => strudelTrack && selectSynthVersion(strudelTrack.id, ver.id)}
              >
                #{ver.number}
              </button>
            </Tooltip>
          ))}
          {strudelTrack && (
            <Tooltip title="New Code Version" description="Create a fresh version (#N+1) on this Code lane">
              <button
                type="button"
                className="synth-ver-pill add"
                onClick={() => addSynthVersion(strudelTrack.id)}
                aria-label="Create new Code version"
              >
                <Plus size={11} />
              </button>
            </Tooltip>
          )}
        </div>
        <Badge variant={hasError ? 'warning' : isRunning ? 'default' : 'outline'}>
          {hasError ? 'ERROR' : isRunning && isPlaying ? 'PLAYING' : 'READY'}
        </Badge>
        {inModal && (
          <div data-guide="code.starters" className="strudel-starters-group">
            {STRUDEL_STARTERS.map((preset) => (
              <Tooltip key={preset.label} title={`Load & evaluate ${preset.label}`}>
                <button
                  type="button"
                  className="daw-ui-btn"
                  onClick={() => {
                    setCode(preset.code);
                    handleEvaluate(preset.code);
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
          <Tooltip
            title="Reference Track"
            description={`Lock groove, chords, and mix context to ${resolvedRefTrack?.name || 'Master'}`}
          >
            <Select value={refTrackId} onValueChange={setRefTrackId}>
              <SelectTrigger
                className="toolbox-select-compact daw-ui-btn strudel-ref-select select-field-trigger"
                data-guide="code.reference"
                aria-label="Reference track for live code context"
                disabled={isGenerating}
              >
                <span>
                  REF: {refTrackId === 'auto' ? 'AUTO' : refTrackId === 'master' ? 'MASTER' : (audioTracks.find((t) => t.id === refTrackId)?.name || 'AUTO').toUpperCase()}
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

        <Tooltip title="Evaluate Pattern (Shift+Enter)">
          <Button
            size="sm"
            variant="default"
            data-guide="code.run" className="strudel-action-btn daw-ui-btn run"
            onClick={() => handleEvaluate()}
          >
            <Play size={11} />
            <span className="daw-btn-label">RUN</span>
          </Button>
        </Tooltip>

        <Tooltip title="Clear Buffer">
          <Button
            size="sm"
            variant="outline"
            className="strudel-action-btn daw-ui-btn danger"
            onClick={handleClear}
            aria-label="Clear code buffer"
          >
            <Trash2 size={11} />
          </Button>
        </Tooltip>

        {!inModal && (
          <Tooltip title="Open Full Code Editor">
            <Button
              size="sm"
              variant="outline"
              className="strudel-action-btn daw-ui-btn"
              onClick={() => setIsModalOpen(true)}
              aria-label="Open full pattern code editor"
            >
              <Maximize2 size={11} />
            </Button>
          </Tooltip>
        )}
      </div>
    </div>
  );

  const renderSplitWorkspace = (inModal = false) => {
    const minLines = inModal ? (focusPane === 'code' ? 7 : 3) : (focusPane === 'code' ? 3 : 2);
    const currentLineCount = Math.max(minLines, code.split('\n').length);

    return (
      <div
        className="strudel-split-workspace"
        data-focus={focusPane}
        data-modal={inModal ? 'true' : 'false'}
      >
        {/* Code Section (Top) */}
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

        {/* Prompt Section + Sparkle & Expander (Bottom) */}
        <div className="strudel-prompt-pane">
          <div
            className="strudel-prompt-box-wrap"
            data-expanded={focusPane === 'prompt' ? 'true' : 'false'}
          >
            <textarea
              data-guide="code.ai-prompt" className="toolbox-text-input strudel-prompt-textarea"
              rows={focusPane === 'prompt' ? 3 : 2}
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
            <Tooltip
              title={focusPane === 'prompt' ? 'Focus Code' : 'Expand Prompt'}
              className="strudel-prompt-expand-wrap"
            >
              <button
                type="button"
                className={`strudel-prompt-expand-btn ${focusPane === 'prompt' ? 'is-active' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setFocusPane((prev) => (prev === 'prompt' ? 'code' : 'prompt'));
                }}
                aria-label={focusPane === 'prompt' ? 'Focus code section' : 'Expand prompt section'}
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                  <polyline points="15 3 21 3 21 9" />
                  <polyline points="9 21 3 21 3 15" />
                  <line x1="21" y1="3" x2="14" y2="10" />
                  <line x1="3" y1="21" x2="10" y2="14" />
                </svg>
              </button>
            </Tooltip>
          </div>

          <Tooltip title={isGenerating ? 'Composing pattern...' : 'Compose with AI (5 CR)'}>
            <Button
              size="sm"
              variant="secondary"
              className="strudel-action-btn strudel-sparkle-btn daw-ui-btn"
              onClick={() => void handleAiCompose()}
              disabled={isGenerating || !aiPrompt.trim()}
              aria-label="Compose pattern with AI (5 credits)"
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
      guideOwner="code" guideAnchor="code.repl" isOpen={isModalOpen && active}
      onClose={() => setIsModalOpen(false)}
      title={`PATTERN CODE • ${(strudelTrack?.name || 'CODE').toUpperCase()}`}
      size="lg"
    >
      <div className="daw-instrument-modal-body">
        {renderToolbar(true)}

        {/* Bi-directional Live Macro Sliders */}
        <div data-guide="code.macros" className="strudel-macro-row">
          <Slider
            label="SPEED"
            min={0.25}
            max={4}
            step={0.25}
            value={extractMacroVal('fast', 1)}
            defaultValue={1}
            onChange={(val) => applyMacroModifier('fast', val)}
            unit="x"
          />
          <Slider
            label="LPF"
            min={100}
            max={12000}
            step={100}
            value={extractMacroVal('lpf', 4200)}
            defaultValue={4200}
            onChange={(val) => applyMacroModifier('lpf', val)}
            unit="Hz"
          />
          <Slider
            label="REVERB"
            min={0}
            max={1}
            step={0.05}
            value={extractMacroVal('room', 0.2)}
            defaultValue={0.2}
            onChange={(val) => applyMacroModifier('room', val)}
            formatValue={(val) => `${Math.round(val * 100)}%`}
          />
          <Slider
            label="DELAY"
            min={0}
            max={0.9}
            step={0.05}
            value={extractMacroVal('delay', 0.15)}
            defaultValue={0.15}
            onChange={(val) => applyMacroModifier('delay', val)}
            formatValue={(val) => `${Math.round(val * 100)}%`}
          />
        </div>

        {/* Dynamic Focus Split Workspace (Code + Bottom Prompt/Sparkle/Expander) */}
        {renderSplitWorkspace(true)}

        {/* Console Terminal Log */}
        <div data-guide="code.log" role="log" aria-label="Composer log" className="strudel-console">
          <div className="strudel-console-header">
            <span className="strudel-console-title">LOG</span>
          </div>
          <div className="strudel-console-body">
            {consoleLogs.map((log, idx) => (
              <div
                key={idx}
                className={`strudel-log-line ${log.includes('[ERR]') ? 'err' : log.includes('[OK]') ? 'ok' : ''}`}
              >
                {log}
              </div>
            ))}
          </div>
        </div>
      </div>
    </Modal>
  );

  if (!strudelTrack) {
    return (
      <div className="strudel-wrap">
        <div className="strudel-empty-card">
          <Terminal size={22} className="strudel-empty-icon" />
          <Tooltip
            title="Pattern Code"
            description="Create a live pattern track to write or prompt synth & drum code."
            className="daw-empty-desc-wrap"
          >
            <p className="strudel-empty-desc">
              Create a live pattern track to write or prompt synth &amp; drum code.
            </p>
          </Tooltip>
          <Button
            data-guide="code.create"
            size="sm"
            variant="default"
            onClick={() => setIsModalOpen(true)}
          >
            <Plus size={13} />
            <span className="daw-create-label-full">CREATE CODE TRACK</span>
            <span className="daw-create-label-short">CREATE</span>
          </Button>
        </div>
        {renderModal()}
      </div>
    );
  }

  return (
    <div className="strudel-wrap daw-compact-instrument-deck">
      {/* Row 1: Single-Row Command Bar */}
      {renderToolbar(false)}

      {/* Row 2+: Dynamic Focus Split Workspace (only mounted here when modal is closed) */}
      {!isModalOpen && renderSplitWorkspace(false)}

      {/* Expanded Full-Featured Pattern Code Editor + Console Modal */}
      {renderModal()}
    </div>
  );
};

