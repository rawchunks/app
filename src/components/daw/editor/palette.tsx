import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import type { ManualToolTab } from '@/components/daw/toolbox/toolbox';
import { ensureMasterChainDevices, getMasterEqDevice, getMasterLimiterDevice } from '@/components/daw/toolbox/chain';
import { useMobile } from '@/hooks/use-viewport';
import { getDecodedAudioBuffer } from '@/lib/audio/fetch';
import { dawEngine } from '@/lib/daw/engine';
import { analyzeDrumResynthBuffer, dspHost } from '@/lib/daw/host';
import { detectKeyAndChords, detectTempoAndBeats, extractMelodyF0 } from '@/lib/daw/neural';
import { shortcutLabel } from '@/lib/daw/shortcuts';
import { secondsPerBar } from '@/lib/daw/snap';
import { useDawStore } from '@/lib/daw/store';
import {
  detectTransientSlices,
  tempoFollowAudioBuffer,
} from '@/lib/daw/stretch';
import type { DeviceKind, TrackType } from '@/lib/daw/types';
import { fetchPluginShelf, wclapHost } from '@/lib/daw/wclap';
import type { RemixMode, Task } from '@/lib/schema';

export type Category =
  | 'all'
  | 'transport'
  | 'workbench'
  | 'tracks'
  | 'edit'
  | 'timing'
  | 'ai'
  | 'devices'
  | 'plugins'
  | 'master';

export interface Item {
  id: string;
  title: string;
  subtitle: string;
  category: Exclude<Category, 'all'>;
  shortcut?: string;
  keywords: string;
  run: () => void | Promise<void>;
}

export interface Props {
  isOpen: boolean;
  onClose: () => void;
  selectedTrackId: string;
  bpm: number;
  bpmMin?: number;
  bpmMax?: number;
  onBpmChange: (nextBpm: number) => void;
  onSelectTrack: (trackId: string) => void;
  onAddTrack: (type: TrackType, opts?: { createNew?: boolean; name?: string }) => void;
  onOpenTool: (tool: ManualToolTab | 'studio', studioTask?: Task) => void;
  onTogglePlay: () => void;
  onStop: () => void;
  onReturnToZero: () => void;
  onToggleLoop: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onCut: () => void;
  onCopy: () => void;
  onPaste: (overlay?: boolean) => void;
  onDelete: () => void;
  onIsolateStems: () => void;
  onOpenCommit: () => void;
  onOpenBranches: () => void;
  onOpenLive: () => void;
  onOpenExport: () => void;
  onOpenShortcuts: () => void;
  onRevertAll: () => void;
  onSelectTask: (task: Task, opts?: { remixMode?: RemixMode; isolate6Stem?: boolean }) => void;
}

const CATEGORIES: ReadonlyArray<{ id: Category; label: string }> = [
  { id: 'all', label: 'ALL' },
  { id: 'transport', label: 'TRANSPORT' },
  { id: 'workbench', label: 'VIEWS' },
  { id: 'tracks', label: 'TRACKS' },
  { id: 'edit', label: 'EDIT' },
  { id: 'timing', label: 'TIMING' },
  { id: 'ai', label: 'AI' },
  { id: 'devices', label: 'FX' },
  { id: 'plugins', label: 'PLUGINS' },
  { id: 'master', label: 'MASTER' },
];

const SNAP_CHOICES: ReadonlyArray<{ id: string; label: string; enabled: boolean }> = [
  { id: 'auto', label: 'Auto', enabled: true },
  { id: 'bar', label: 'Bar', enabled: true },
  { id: '1/4', label: '1/4 Note', enabled: true },
  { id: '1/8', label: '1/8 Note', enabled: true },
  { id: '1/16', label: '1/16 Note', enabled: true },
  { id: '1/32', label: '1/32 Note', enabled: true },
  { id: 'off', label: 'Off', enabled: false },
];

const METER_CHOICES: ReadonlyArray<[number, number]> = [
  [4, 4],
  [6, 4],
  [3, 4],
  [5, 4],
  [6, 8],
  [7, 8],
];

const STOCK_DEVICES: ReadonlyArray<{ kind: DeviceKind; name: string; desc: string }> = [
  { kind: 'sculpt', name: 'Wave Sculpt', desc: 'Shape punch, warmth, and drive' },
  { kind: 'eq', name: '8-Band EQ', desc: '24-band dynamic M/S, linear phase, and surgical equalizer' },
  { kind: 'comp', name: 'Compressor', desc: 'VCA, Opto, FET, multiband, and upward/downward dynamics' },
  { kind: 'exciter', name: 'Harmonic Exciter', desc: 'Air sheen with sibilance guard' },
  { kind: 'saturator', name: 'Saturator', desc: 'Analog tape, tube, ringfold, vintage clock, and harmonic warmth' },
  { kind: 'clipper', name: 'Clipper', desc: 'Zero-latency 8x oversampled soft, hard, and wavefold clipper' },
  { kind: 'reverb', name: 'Reverb', desc: 'True stereo hall, room, vintage, bloom, and gated space' },
  { kind: 'delay', name: 'Stereo Delay', desc: 'Tempo-synced echo, ping-pong, lo-fi clock, and spectral unmask' },
  { kind: 'filter', name: 'Resonant Filter', desc: 'Diode acid, 15-mode, 42 dB steep, slew, dispersion, and vowel filter' },
  { kind: 'pitch', name: 'Pitch & Tune', desc: 'Scale-locked vocal and polyphonic instrument tuning' },
  { kind: 'modulator', name: 'Modulator', desc: 'Chorus, ensemble, flanger, phaser, and vibe motion' },
  { kind: 'limiter', name: 'True-Peak Limiter', desc: 'Mastering ceiling, clipper, loudness target, and dither' },
];

const BUILTIN_PLUGINS: ReadonlyArray<{ id: string; name: string; desc: string }> = [
  { id: 'space.rawchunks.amp', name: 'Amp', desc: 'Tube guitar and bass amp with dual cabinet contour' },
  { id: 'space.rawchunks.denoise', name: 'Voice Clean', desc: 'Adaptive vocal noise reduction, voice focus, and room de-reverb' },
  { id: 'space.rawchunks.sculptor', name: 'Balance', desc: 'Spectral balance shaper with tilt, imprint, and sidechain' },
  { id: 'space.rawchunks.deess', name: 'De-Ess', desc: 'Dynamic vocal sibilance attenuation' },
  { id: 'space.rawchunks.align', name: 'Align', desc: 'Sub-millisecond multi-mic and phrase time alignment' },
  { id: 'space.rawchunks.phase', name: 'Phase', desc: 'Sub-sample phase alignment, all-pass rotation, and auto-lock' },
  { id: 'space.rawchunks.tuner', name: 'Tuner', desc: 'Chromatic strobe tuner with mute toggle and cents readout' },
  { id: 'space.rawchunks.space', name: 'Orbit', desc: '3D spatial dome and object orbit processor' },
  { id: 'space.rawchunks.synth', name: 'Synth', desc: '64-voice polyphonic MPE VA, TZFM, wavetable, SuperSaw, Tine FM, Acid, Delta & FoldFM synth' },
  { id: 'space.rawchunks.mtrans', name: 'Multiband Transient', desc: '3-band low, mid, and high attack & sustain transient shaper' },
  { id: 'space.rawchunks.vocoder', name: 'Vocoder', desc: '24-band live vocoder with band map, formant shift, and chord carrier' },
  { id: 'space.rawchunks.split', name: 'Split', desc: '3-band crossover, Mid-Side, parallel, and percussive/tonal splitter with Haas width' },
  { id: 'space.rawchunks.formant', name: 'Formant', desc: 'Vocal-tract formant sculptor and scale-locked stereo harmonizer' },
  { id: 'space.rawchunks.repair', name: 'Repair', desc: 'Real-time de-click, de-clip, harmonic de-hum, and de-plosive restoration' },
  { id: 'space.rawchunks.plate', name: 'Plate', desc: 'Physical steel plate, spring, and nonlinear shimmer reverb' },
  { id: 'space.rawchunks.conv', name: 'Convolve', desc: 'Zero-latency true stereo impulse convolver with 10 procedural creative spaces' },
  { id: 'space.rawchunks.gate', name: 'Gate', desc: 'Dynamics gate/ducker, 16-step rhythmic pulse shaper, and M/S spectral gate' },
  { id: 'space.rawchunks.granule', name: 'Granule', desc: '64-grain stereo granular cloud with 4 playheads, key snap, and morph macro' },
  { id: 'space.rawchunks.midifx', name: 'MidiFX', desc: 'Zero-latency MIDI arp, parallel chords, acid bass, amalgam, trio, and mutate' },
  { id: 'space.rawchunks.shift', name: 'Shift', desc: '3-band stereo frequency shifter with quadrature fuzz and MIDI tracking' },
  { id: 'space.rawchunks.glitch', name: 'Glitch', desc: 'Dual 16-step beat-synced stutter, 4-corner XY morph, and stateful repeater' },
  { id: 'space.rawchunks.modal', name: 'Modal', desc: 'Polyphonic cross-feedback delay matrix, 48-band coil bank, and atomic resonator' },
  { id: 'space.rawchunks.swarm', name: 'Swarm', desc: '16-voice MPE flocking wavetable, stochastic walk, fold, and wave-terrain synth' },
];

function scoreItem(item: Item, tokens: readonly string[]): number {
  if (tokens.length === 0) return 1;
  const title = item.title.toLowerCase();
  const hay = `${title} ${item.subtitle.toLowerCase()} ${item.keywords.toLowerCase()} ${item.category}`;
  let score = 0;
  for (const tok of tokens) {
    if (!hay.includes(tok)) return 0;
    if (title.startsWith(tok)) score += 6;
    else if (title.includes(tok)) score += 3;
    else score += 1;
  }
  return score;
}

export const Palette: React.FC<Props> = ({
  isOpen,
  onClose,
  selectedTrackId,
  bpm,
  bpmMin = 40,
  bpmMax = 240,
  onBpmChange,
  onSelectTrack,
  onAddTrack,
  onOpenTool,
  onTogglePlay,
  onStop,
  onReturnToZero,
  onToggleLoop,
  onUndo,
  onRedo,
  onCut,
  onCopy,
  onPaste,
  onDelete,
  onIsolateStems,
  onOpenCommit,
  onOpenBranches,
  onOpenLive,
  onOpenExport,
  onOpenShortcuts,
  onRevertAll,
  onSelectTask,
}) => {
  const isMobile = useMobile();
  const tracks = useDawStore((s) => s.tracks);
  const songScore = useDawStore((s) => s.songScore);
  const duration = useDawStore((s) => s.duration);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<Category>('all');
  const [page, setPage] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const abMatchByTrackRef = useRef<Map<string, boolean>>(new Map());
  const inputRef = useRef<HTMLInputElement | null>(null);

  const perPage = isMobile ? 4 : 7;

  useEffect(() => {
    if (!isOpen) return;
    setQuery('');
    setCategory('all');
    setPage(0);
    setActiveIndex(0);
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isOpen]);

  const commitBpm = useCallback(
    (next: number) => {
      const clamped = Math.max(bpmMin, Math.min(bpmMax, Math.round(next)));
      onBpmChange(clamped);
      dawEngine.setBpm(clamped);
      toast.message(`Tempo set to ${clamped} BPM`);
    },
    [bpmMax, bpmMin, onBpmChange],
  );

  const insertPlugin = useCallback(
    async (pluginId: string, pluginName: string) => {
      const targetId = selectedTrackId || 'master';
      const st = useDawStore.getState();
      const created = st.addTrackDevice(targetId, 'wclap');
      onOpenTool('dsp');
      try {
        await dawEngine.init();
        const shelf = await fetchPluginShelf();
        const manifest = shelf.find((item) => item.id === pluginId);
        if (!manifest) {
          toast.error(`${pluginName} is unavailable right now`);
          return;
        }
        const inst = await wclapHost.instantiate(manifest, targetId, created.id);
        const nextParams: Record<string, number> = {};
        for (const p of inst.manifest.params) {
          if (p.readonly) continue;
          const key = p.key ?? String(p.id);
          nextParams[key] = inst.params.get(key) ?? p.defaultValue ?? p.default ?? p.min;
        }
        useDawStore.getState().updateTrackDevice(targetId, created.id, {
          pluginId: inst.manifest.id,
          name: inst.manifest.name,
          enabled: true,
          bypassed: false,
          params: nextParams,
        });
        toast.success(`Inserted ${inst.manifest.name}`);
      } catch (err) {
        console.warn('[palette] Plugin insert failed:', err);
        toast.error(`Could not load ${pluginName}`);
      }
    },
    [onOpenTool, selectedTrackId],
  );

  const items = useMemo<Item[]>(() => {
    const targetId = selectedTrackId || 'master';
    const nudge = (dir: -1 | 1, bars: boolean) => {
      const st = useDawStore.getState();
      const total = st.duration > 0 ? st.duration : Math.max(60, duration);
      const step = bars ? secondsPerBar(st.bpm || bpm || 120, st.timeSignature) : 60 / (st.bpm || bpm || 120);
      const next = Math.max(0, Math.min(total, st.playhead + dir * step));
      dawEngine.seek(next);
      st.setPlayhead(next, true);
    };

    const list: Item[] = [
      // TRANSPORT
      {
        id: 'transport-play',
        title: 'Play / Pause',
        subtitle: 'Toggle arrangement playback',
        category: 'transport',
        shortcut: 'Space',
        keywords: 'play pause transport audition',
        run: onTogglePlay,
      },
      {
        id: 'transport-stop',
        title: 'Stop Playback',
        subtitle: 'Stop transport and reset playhead',
        category: 'transport',
        keywords: 'stop halt transport',
        run: onStop,
      },
      {
        id: 'transport-start',
        title: 'Return to Start',
        subtitle: 'Jump playhead to 0:00.0',
        category: 'transport',
        shortcut: 'Home',
        keywords: 'rewind zero home start',
        run: onReturnToZero,
      },
      {
        id: 'transport-loop',
        title: 'Toggle Loop Playback',
        subtitle: 'Loop active selection or full arrangement',
        category: 'transport',
        shortcut: 'L',
        keywords: 'loop repeat cycle',
        run: onToggleLoop,
      },
      {
        id: 'transport-click',
        title: 'Toggle Metronome Click',
        subtitle: 'Turn beat click track on or off',
        category: 'transport',
        shortcut: 'K',
        keywords: 'metronome click count beat',
        run: () => {
          const st = useDawStore.getState();
          st.toggleMetronome();
          const enabled = useDawStore.getState().metronomeEnabled;
          dspHost.setMetronome(enabled);
          toast.message(enabled ? 'Click On' : 'Click Off');
        },
      },
      {
        id: 'transport-record',
        title: 'Start / Stop Recording',
        subtitle: 'Record live audio onto armed or focused track',
        category: 'transport',
        shortcut: 'R',
        keywords: 'record mic take capture live',
        run: async () => {
          if (dawEngine.isRecording()) {
            try {
              const takes = await dawEngine.stopRecording();
              if (takes.length > 0) toast.success(`Recorded ${takes.length} take${takes.length > 1 ? 's' : ''}`);
            } catch (err) {
              console.warn('[palette] Stop recording failed:', err);
              toast.error('Could not stop recording');
            }
            return;
          }
          const st = useDawStore.getState();
          try {
            await dawEngine.startRecording({ countInBars: st.countInBars });
            toast.message('Recording started');
          } catch (err) {
            console.warn('[palette] Start recording failed:', err);
            toast.error('Microphone access is needed to record');
          }
        },
      },
      {
        id: 'transport-retro',
        title: 'Capture Last 60s Audio',
        subtitle: 'Commit buffered live audio onto the active track',
        category: 'transport',
        keywords: 'retrospective 60s capture buffer log',
        run: async () => {
          try {
            const st = useDawStore.getState();
            const target =
              st.tracks.find((t) => t.id !== 'master' && Boolean(t.armed ?? t.recordArmed)) ??
              st.tracks.find((t) => t.id === targetId && t.id !== 'master') ??
              st.tracks[0];
            const captured = await dawEngine.commitRetrospectiveAudio(target?.id, 60);
            if (captured) toast.success(`Captured ${captured.duration.toFixed(1)}s`);
            else toast.info('No recent live audio to capture yet');
          } catch (err) {
            console.warn('[palette] Retrospective capture failed:', err);
            toast.error('Could not capture recent audio');
          }
        },
      },
      {
        id: 'transport-ab',
        title: 'Toggle Global A/B Compare',
        subtitle: 'Bypass FX and mastering to compare with original mix',
        category: 'transport',
        keywords: 'ab compare original bypass reference',
        run: () => {
          useDawStore.getState().toggleAbCompare();
          const active = useDawStore.getState().abCompareOriginal;
          toast.message(active ? 'A/B: Original' : 'A/B: Processed Mix');
        },
      },
      {
        id: 'track-match-ab',
        title: 'Match A/B',
        subtitle: 'Toggle loudness-matched delay-aligned dry/wet rack comparison on active track',
        category: 'devices',
        keywords: 'match ab loudness dry wet compare rack level',
        run: () => {
          const prev = abMatchByTrackRef.current.get(targetId) ?? false;
          const next = !prev;
          abMatchByTrackRef.current.set(targetId, next);
          if (typeof dawEngine.setTrackAbMatch === 'function') {
            dawEngine.setTrackAbMatch(targetId, next);
          }
          toast.message(next ? 'Match A/B: Loudness-Matched Dry' : 'Match A/B: Processed Chain');
        },
      },
      {
        id: 'instr-resynth-drum',
        title: 'Resynth Drum',
        subtitle: 'Extract pitch, modal partials, and noise from audio into drum synthesis',
        category: 'tracks',
        keywords: 'resynth drum modal fm hit analyze audio percussion',
        run: async () => {
          const st = useDawStore.getState();
          const srcTrack =
            st.tracks.find((t) => t.id === targetId && t.clips.length > 0) ??
            st.tracks.find((t) => t.id !== 'master' && t.clips.length > 0);
          const clip = srcTrack?.clips[0];
          const buf =
            clip?.buffer ??
            (srcTrack && clip ? dawEngine.getClipAudioBuffer(srcTrack.id, clip.id) : undefined) ??
            (clip?.url ? await getDecodedAudioBuffer(clip.url, 'high').catch(() => undefined) : undefined);

          if (buf && buf.length >= 64) {
            const ch0 = buf.getChannelData(0);
            const ch1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : null;
            const len = Math.min(buf.length, Math.round((buf.sampleRate || 48000) * 2));
            const mono = new Float32Array(len);
            for (let i = 0; i < len; i++) {
              mono[i] = ch1 ? 0.5 * (ch0[i] + ch1[i]) : ch0[i];
            }
            const model = await analyzeDrumResynthBuffer(mono, buf.sampleRate || 48000);
            const drumTrack =
              st.tracks.find((t) => t.type === 'sequencer' || t.instrumentKind === 'drums') ??
              st.addInstrumentTrack('drums', 'Drums');
            const existingDev = (drumTrack.devices ?? []).find((d) => d.kind === 'drums');
            const dev = existingDev ?? st.addTrackDevice(drumTrack.id, 'drums');
            const f0 =
              model.partials[0]?.freqHz ||
              Array.from(model.pitchHz).find((hz) => hz > 25 && hz < 4000) ||
              65;
            const ratio = model.partials.length >= 2 && f0 > 0 ? model.partials[1].freqHz / f0 : 1.5;
            const isInharmonic = Math.abs(ratio - Math.round(ratio)) > 0.14;
            const pitchSemi = Math.max(-12, Math.min(12, Math.round(12 * Math.log2(f0 / 55))));
            const avgDecay =
              model.partials.length > 0
                ? model.partials.slice(0, 4).reduce((acc, p) => acc + p.decaySec, 0) /
                  Math.min(4, model.partials.length)
                : 0.35;
            const decayScale = Math.max(0.1, Math.min(2.0, Number((avgDecay / 0.25).toFixed(2))));
            const centroidHz =
              model.partials.length > 0
                ? model.partials.reduce((acc, p) => acc + p.freqHz * p.amp, 0) /
                  Math.max(1e-6, model.partials.reduce((acc, p) => acc + p.amp, 0))
                : 1200;
            const toneVal = Math.max(0, Math.min(1, Number((Math.log2(Math.max(80, centroidHz) / 80) / 8).toFixed(2))));
            st.updateTrackDevice(drumTrack.id, dev.id, {
              params: {
                kit: isInharmonic ? 'modal' : 'fm',
                tone: toneVal,
                voicePitch0: pitchSemi,
                voiceDecay0: decayScale,
              },
            });
            st.setSelectedTrackId(drumTrack.id);
            st.setActiveWorkbenchTab('instruments');
            onOpenTool('drums');
            toast.success(
              `Resynthesized ${Math.round(f0)} Hz (${model.partials.length} partials) → ${isInharmonic ? 'MODAL' : 'FM'}`,
            );
            return;
          }

          st.setActiveWorkbenchTab('instruments');
          onOpenTool('drums');
          st.openSynthModal('sequencer');
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('daw:drum-resynth'));
          }
        },
      },
      {
        id: 'instr-neural-clone',
        title: 'Neural Clone',
        subtitle: 'Clone a 3-second sample into a playable instrument phrase in Sampler',
        category: 'ai',
        keywords: 'neural clone instrument sampler 3s render voice synth',
        run: () => {
          const st = useDawStore.getState();
          st.setActiveWorkbenchTab('instruments');
          onOpenTool('sample');
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('daw:sampler-clone'));
          }
        },
      },
      {
        id: 'instr-burn-midifx',
        title: 'Burn MidiFX',
        subtitle: 'Commit MidiFX pattern output into concrete editable MIDI notes on Keys',
        category: 'tracks',
        keywords: 'burn midifx commit arp acid chord amalgam trio mutate midi notes keys',
        run: () => {
          const st = useDawStore.getState();
          st.setActiveWorkbenchTab('instruments');
          onOpenTool('keys');
          st.openSynthModal('pianoroll');
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('daw:keys-burn-midifx'));
          }
        },
      },
      {
        id: 'transport-dim-solo',
        title: 'Toggle Dim Solo (-12 dB)',
        subtitle: 'Attenuate non-solo tracks instead of muting completely',
        category: 'transport',
        keywords: 'dim solo monitor mix',
        run: () => {
          const st = useDawStore.getState();
          st.setDimSolo(!st.dimSolo);
          toast.message(!st.dimSolo ? 'Dim Solo On' : 'Dim Solo Off');
        },
      },
      {
        id: 'transport-mono',
        title: 'Toggle Master Mono Sum',
        subtitle: 'Check phase and mix translation in mono',
        category: 'transport',
        keywords: 'mono stereo sum phase master',
        run: () => {
          const st = useDawStore.getState();
          st.setMonoMaster(!st.monoMaster);
          toast.message(!st.monoMaster ? 'Master Mono On' : 'Master Stereo');
        },
      },
      {
        id: 'transport-nudge-back-beat',
        title: 'Nudge Playhead Back 1 Beat',
        subtitle: 'Step playhead backward by one beat',
        category: 'transport',
        shortcut: '←',
        keywords: 'nudge step back beat seek',
        run: () => nudge(-1, false),
      },
      {
        id: 'transport-nudge-fwd-beat',
        title: 'Nudge Playhead Forward 1 Beat',
        subtitle: 'Step playhead forward by one beat',
        category: 'transport',
        shortcut: '→',
        keywords: 'nudge step forward beat seek',
        run: () => nudge(1, false),
      },
      {
        id: 'transport-nudge-back-bar',
        title: 'Nudge Playhead Back 1 Bar',
        subtitle: 'Step playhead backward by one measure',
        category: 'transport',
        shortcut: 'Shift+←',
        keywords: 'nudge step back bar measure',
        run: () => nudge(-1, true),
      },
      {
        id: 'transport-nudge-fwd-bar',
        title: 'Nudge Playhead Forward 1 Bar',
        subtitle: 'Step playhead forward by one measure',
        category: 'transport',
        shortcut: 'Shift+→',
        keywords: 'nudge step forward bar measure',
        run: () => nudge(1, true),
      },

      // WORKBENCH VIEWS
      {
        id: 'view-mix',
        title: 'Open Channel Mixer (MIX)',
        subtitle: 'Faders, pan, HPF, routing, and aux sends',
        category: 'workbench',
        keywords: 'mixer faders channels mix console',
        run: () => {
          onOpenTool('mixer');
          useDawStore.getState().setActiveWorkbenchTab('master');
        },
      },
      {
        id: 'view-eq',
        title: 'Open Masking EQ (EQ)',
        subtitle: '8-band dynamic M/S EQ with cross-track collision view',
        category: 'workbench',
        keywords: 'eq equalizer masking spectrum carve',
        run: () => {
          onOpenTool('mixer');
          useDawStore.getState().setActiveWorkbenchTab('eq');
        },
      },
      {
        id: 'view-fx',
        title: 'Open FX Rack (FX)',
        subtitle: 'Insert and edit track effects and studio plugins',
        category: 'workbench',
        keywords: 'fx rack chain devices plugins',
        run: () => {
          onOpenTool('dsp');
          useDawStore.getState().setActiveWorkbenchTab('fx');
        },
      },
      {
        id: 'view-instr',
        title: 'Open Instruments (INSTR)',
        subtitle: 'Keys synth, drum sequencer, sampler, and pattern studio',
        category: 'workbench',
        keywords: 'instruments keys drums sampler pattern synth',
        run: () => {
          onOpenTool('keys');
          useDawStore.getState().setActiveWorkbenchTab('instruments');
        },
      },
      {
        id: 'view-master',
        title: 'Open Master Bus (MST)',
        subtitle: 'Master EQ, bus compression, true-peak limiter, and loudness',
        category: 'workbench',
        keywords: 'master bus loudness lufs limiter',
        run: () => {
          onSelectTrack('master');
          onOpenTool('mixer');
          useDawStore.getState().setActiveWorkbenchTab('bus');
        },
      },
      {
        id: 'view-spatial',
        title: 'Open 3D Spatial Stage',
        subtitle: 'Position stems in azimuth, elevation, distance, and orbit',
        category: 'workbench',
        keywords: '3d spatial orbit dome stage pan',
        run: () => {
          onOpenTool('mixer');
          useDawStore.getState().setActiveWorkbenchTab('stage');
        },
      },
      {
        id: 'view-history',
        title: 'Open Takes & History',
        subtitle: 'Browse generated takes and saved arrangement snapshots',
        category: 'workbench',
        keywords: 'history takes versions snapshots',
        run: () => {
          useDawStore.getState().setActiveWorkbenchTab('history');
          onOpenTool('history');
        },
      },
      {
        id: 'view-ai-edits',
        title: 'Open AI Edits Panel',
        subtitle: 'Edit, layer, extend, accompany, remix, or extract',
        category: 'workbench',
        keywords: 'ai edits deck generate repaint',
        run: () => {
          useDawStore.getState().setActiveRightTab('create');
          onOpenTool('studio');
        },
      },
      {
        id: 'view-lyrics',
        title: 'Open Synced Lyrics Panel',
        subtitle: 'View, edit, extract, and align song lyrics',
        category: 'workbench',
        keywords: 'lyrics words sync karaoke align',
        run: () => {
          useDawStore.getState().setActiveRightTab('lyrics');
          onOpenTool('studio');
        },
      },
      {
        id: 'view-assistant',
        title: 'Open Mix Assistant',
        subtitle: 'Scan tonal balance and stage loudness-matched adjustments',
        category: 'workbench',
        keywords: 'assistant mix coach scan balance',
        run: () => {
          useDawStore.getState().setActiveRightTab('assistant');
          onOpenTool('studio');
        },
      },
      {
        id: 'view-auto-toggle',
        title: 'Toggle Automation Lanes',
        subtitle: 'Show or hide volume, pan, and device automation curves',
        category: 'workbench',
        shortcut: 'A',
        keywords: 'automation lanes curves envelope',
        run: () => {
          const st = useDawStore.getState();
          st.setAutomationVisible(!st.automationVisible);
        },
      },
      {
        id: 'view-auto-capture',
        title: 'Capture Automation Snapshot',
        subtitle: 'Write current track and device settings at the playhead',
        category: 'workbench',
        shortcut: 'Shift+A',
        keywords: 'capture automation snapshot keyframe',
        run: () => {
          const st = useDawStore.getState();
          const tSec = Number((dawEngine.getCurrentTime() || st.playhead || 0).toFixed(3));
          st.captureAutomationSnapshot(targetId, tSec);
          toast.success(`Captured automation at ${tSec.toFixed(1)}s`);
        },
      },

      // TRACKS & INSTRUMENTS
      {
        id: 'track-add-keys',
        title: 'New Keys Synth Track',
        subtitle: 'Add a polyphonic synth and piano roll track',
        category: 'tracks',
        keywords: 'new add keys piano synth midi',
        run: () => onAddTrack('pianoroll', { createNew: true }),
      },
      {
        id: 'track-add-drums',
        title: 'New Drum Sequencer Track',
        subtitle: 'Add a 16-step percussion and drum rack track',
        category: 'tracks',
        keywords: 'new add drums beat sequencer percussion',
        run: () => onAddTrack('sequencer', { createNew: true }),
      },
      {
        id: 'track-add-sampler',
        title: 'New Sampler Track',
        subtitle: 'Add a multi-zone audio chopper and sampler track',
        category: 'tracks',
        keywords: 'new add sampler chop slice sample',
        run: () => onAddTrack('sample', { createNew: true }),
      },
      {
        id: 'track-add-pattern',
        title: 'New Pattern Track',
        subtitle: 'Add a live algorithmic pattern track',
        category: 'tracks',
        keywords: 'new add pattern live code synth',
        run: () => onAddTrack('strudel', { createNew: true }),
      },
      {
        id: 'track-add-audio',
        title: 'New Audio Track',
        subtitle: 'Add a blank audio recording and stem track',
        category: 'tracks',
        keywords: 'new add audio track stem record',
        run: () => onAddTrack('stem', { createNew: true }),
      },
      {
        id: 'track-isolate',
        title: 'Isolate Stems',
        subtitle: 'Separate full arrangement into editable stem lanes',
        category: 'tracks',
        keywords: 'isolate split stems vocals drums bass',
        run: onIsolateStems,
      },
      {
        id: 'track-mute',
        title: 'Mute / Unmute Focused Track',
        subtitle: 'Toggle mute on the currently selected track',
        category: 'tracks',
        shortcut: 'M',
        keywords: 'mute silence track channel',
        run: () => {
          const st = useDawStore.getState();
          const tr = st.tracks.find((t) => t.id === targetId);
          if (!tr) return;
          const cur = tr.mixer?.muted ?? tr.muted ?? false;
          st.updateTrackMixer(targetId, { muted: !cur });
        },
      },
      {
        id: 'track-solo',
        title: 'Solo / Unsolo Focused Track',
        subtitle: 'Isolate playback of the selected track',
        category: 'tracks',
        shortcut: 'Shift+S',
        keywords: 'solo isolate monitor track',
        run: () => {
          const st = useDawStore.getState();
          const tr = st.tracks.find((t) => t.id === targetId);
          if (!tr) return;
          const cur = tr.mixer?.solo ?? tr.solo ?? false;
          st.updateTrackMixer(targetId, { solo: !cur });
        },
      },
      {
        id: 'track-arm',
        title: 'Arm / Disarm Track for Recording',
        subtitle: 'Toggle live record arm on focused non-master track',
        category: 'tracks',
        keywords: 'arm record input monitor mic',
        run: () => {
          const st = useDawStore.getState();
          const id = targetId !== 'master' ? targetId : st.tracks.find((t) => t.id !== 'master')?.id;
          if (!id) {
            toast.info('Add or select a track to arm');
            return;
          }
          st.toggleTrackArm(id);
        },
      },
      {
        id: 'track-split-clip',
        title: 'Split Clip at Playhead',
        subtitle: 'Slice the active clip cleanly at the current playhead time',
        category: 'tracks',
        shortcut: 'S',
        keywords: 'split slice razor clip cut playhead',
        run: () => {
          const st = useDawStore.getState();
          const track = st.tracks.find((t) => t.id === targetId);
          const tSec = Number((dawEngine.getCurrentTime() || st.playhead || 0).toFixed(3));
          const clip = track?.clips.find((c) => tSec > c.startTime + 0.04 && tSec < c.startTime + c.duration - 0.04);
          if (track && clip) {
            st.splitClipAt(track.id, clip.id, tSec);
            toast.success(`Split ${track.name} at ${tSec.toFixed(1)}s`);
          } else {
            toast.info('Place playhead inside a clip to split');
          }
        },
      },
      {
        id: 'track-select-all',
        title: 'Select Full Arrangement',
        subtitle: 'Span selection across the entire timeline',
        category: 'tracks',
        shortcut: shortcutLabel('A'),
        keywords: 'select all full arrangement range',
        run: () => {
          const st = useDawStore.getState();
          const total = st.duration > 0 ? st.duration : 60;
          st.setSelection({ start: 0, end: Number(total.toFixed(3)) });
        },
      },
      {
        id: 'track-clear-selection',
        title: 'Clear Timeline Selection',
        subtitle: 'Remove active range selection on the board',
        category: 'tracks',
        shortcut: 'Esc',
        keywords: 'clear selection deselect range',
        run: () => useDawStore.getState().setSelection(null),
      },

      // EDIT & PROJECT
      {
        id: 'edit-undo',
        title: 'Undo',
        subtitle: 'Step back to previous arrangement state',
        category: 'edit',
        shortcut: shortcutLabel('Z'),
        keywords: 'undo revert back history',
        run: onUndo,
      },
      {
        id: 'edit-redo',
        title: 'Redo',
        subtitle: 'Re-apply undone arrangement change',
        category: 'edit',
        shortcut: shortcutLabel('Z', true),
        keywords: 'redo forward history',
        run: onRedo,
      },
      {
        id: 'edit-cut',
        title: 'Cut Selection',
        subtitle: 'Cut selected timeline segment to clipboard',
        category: 'edit',
        shortcut: shortcutLabel('X'),
        keywords: 'cut clipboard remove segment',
        run: onCut,
      },
      {
        id: 'edit-copy',
        title: 'Copy Selection',
        subtitle: 'Copy selected timeline segment to clipboard',
        category: 'edit',
        shortcut: shortcutLabel('C'),
        keywords: 'copy clipboard duplicate segment',
        run: onCopy,
      },
      {
        id: 'edit-paste',
        title: 'Paste Selection (Replace)',
        subtitle: 'Paste clipboard audio at playhead replacing range',
        category: 'edit',
        shortcut: shortcutLabel('V'),
        keywords: 'paste insert replace clipboard',
        run: () => onPaste(false),
      },
      {
        id: 'edit-paste-overlay',
        title: 'Paste Selection (Overlay)',
        subtitle: 'Paste clipboard audio as an overlay layer',
        category: 'edit',
        shortcut: shortcutLabel('V', true),
        keywords: 'paste overlay layer stack clipboard',
        run: () => onPaste(true),
      },
      {
        id: 'edit-delete',
        title: 'Delete Selection',
        subtitle: 'Carve out selected timeline segment',
        category: 'edit',
        shortcut: shortcutLabel('D'),
        keywords: 'delete carve silence remove segment',
        run: onDelete,
      },
      {
        id: 'edit-commit',
        title: 'Save Arrangement Snapshot',
        subtitle: 'Create a named checkpoint on the current branch',
        category: 'edit',
        shortcut: shortcutLabel('S'),
        keywords: 'save commit snapshot checkpoint',
        run: onOpenCommit,
      },
      {
        id: 'edit-branches',
        title: 'Open Branches & Versions',
        subtitle: 'Switch branches, compare mixes, or restore snapshots',
        category: 'edit',
        keywords: 'branch version diff history',
        run: onOpenBranches,
      },
      {
        id: 'edit-live',
        title: 'Open Live Collaboration Room',
        subtitle: 'Invite collaborators or join a live studio session',
        category: 'edit',
        keywords: 'live room collaborate share invite',
        run: onOpenLive,
      },
      {
        id: 'edit-export',
        title: 'Export Audio & Project',
        subtitle: 'Render WAV, FLAC, MP3, MIDI, or project bundle',
        category: 'edit',
        keywords: 'export bounce download wav flac mp3 midi',
        run: onOpenExport,
      },
      {
        id: 'edit-shortcuts',
        title: 'Show Keyboard Shortcuts',
        subtitle: 'View complete keyboard shortcut reference',
        category: 'edit',
        shortcut: '?',
        keywords: 'shortcuts keys help keybindings',
        run: onOpenShortcuts,
      },
      {
        id: 'edit-revert',
        title: 'Revert All Changes',
        subtitle: 'Restore arrangement back to initial version',
        category: 'edit',
        keywords: 'revert reset discard restore all',
        run: onRevertAll,
      },

      // AI OPERATIONS
      {
        id: 'ai-edit',
        title: 'AI Edit Selection',
        subtitle: 'Repaint or refine the selected timeline region',
        category: 'ai',
        shortcut: 'Shift+R',
        keywords: 'ai edit repaint modify section',
        run: () => onSelectTask('edit'),
      },
      {
        id: 'ai-layer',
        title: 'AI Layer New Instrument',
        subtitle: 'Generate a new synchronized musical layer',
        category: 'ai',
        keywords: 'ai layer add instrument lego stem',
        run: () => onSelectTask('lego'),
      },
      {
        id: 'ai-extend',
        title: 'AI Extend Arrangement',
        subtitle: 'Continue the track seamlessly beyond its end',
        category: 'ai',
        keywords: 'ai extend longer continue outro',
        run: () => onSelectTask('extend'),
      },
      {
        id: 'ai-accompany',
        title: 'AI Accompany Track',
        subtitle: 'Build full backing instrumentation around a melody or vocal',
        category: 'ai',
        keywords: 'ai accompany backing complete band',
        run: () => onSelectTask('complete'),
      },
      {
        id: 'ai-remix-style',
        title: 'AI Style Remix',
        subtitle: 'Reimagine arrangement genre, groove, and production style',
        category: 'ai',
        keywords: 'ai remix style genre transform',
        run: () => onSelectTask('remix', { remixMode: 'style' }),
      },
      {
        id: 'ai-remix-voice',
        title: 'AI Voice Swap',
        subtitle: 'Replace vocals with a voice from your library',
        category: 'ai',
        keywords: 'ai voice swap singer vocal remix',
        run: () => onSelectTask('remix', { remixMode: 'voice' }),
      },
      {
        id: 'ai-extract',
        title: 'AI Extract Single Stem',
        subtitle: 'Pull a single isolated stem out of the mix',
        category: 'ai',
        keywords: 'ai extract stem vocals drums bass guitar',
        run: () => onSelectTask('extract'),
      },
      {
        id: 'ai-isolate-6',
        title: 'AI Isolate 6-Stem Split',
        subtitle: 'Separate mix into full 6-stem arrangement',
        category: 'ai',
        keywords: 'ai isolate 6 stem separate split',
        run: () => onSelectTask('extract', { isolate6Stem: true }),
      },

      // MASTERING TARGETS & TOOLS
      {
        id: 'master-target-str',
        title: 'Master Target: Streaming (-14 LUFS)',
        subtitle: 'Set target loudness -14 LUFS and ceiling -1.0 dBTP',
        category: 'master',
        keywords: 'master streaming -14 lufs loudness ceiling',
        run: () => {
          const st = useDawStore.getState();
          const ensured = ensureMasterChainDevices(st.tracks);
          if (ensured.changed) {
            useDawStore.setState((s) => ({
              tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, devices: ensured.devices } : t)),
            }));
          }
          const lim = getMasterLimiterDevice(useDawStore.getState().tracks);
          if (lim) {
            useDawStore.getState().updateTrackDevice('master', lim.id, {
              enabled: true,
              bypassed: false,
              params: { ...lim.params, targetLufs: -14, ceilingDb: -1.0 },
            });
          }
          toast.success('Master target set to -14 LUFS / -1.0 dBTP');
        },
      },
      {
        id: 'master-target-clb',
        title: 'Master Target: Club (-9 LUFS)',
        subtitle: 'Set target loudness -9 LUFS and ceiling -0.3 dBTP',
        category: 'master',
        keywords: 'master club -9 lufs loud ceiling',
        run: () => {
          const st = useDawStore.getState();
          const ensured = ensureMasterChainDevices(st.tracks);
          if (ensured.changed) {
            useDawStore.setState((s) => ({
              tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, devices: ensured.devices } : t)),
            }));
          }
          const lim = getMasterLimiterDevice(useDawStore.getState().tracks);
          if (lim) {
            useDawStore.getState().updateTrackDevice('master', lim.id, {
              enabled: true,
              bypassed: false,
              params: { ...lim.params, targetLufs: -9, ceilingDb: -0.3 },
            });
          }
          toast.success('Master target set to -9 LUFS / -0.3 dBTP');
        },
      },
      {
        id: 'master-target-brc',
        title: 'Master Target: Broadcast (-23 LUFS)',
        subtitle: 'Set target loudness -23 LUFS and ceiling -2.0 dBTP',
        category: 'master',
        keywords: 'master broadcast -23 lufs dynamic ceiling',
        run: () => {
          const st = useDawStore.getState();
          const ensured = ensureMasterChainDevices(st.tracks);
          if (ensured.changed) {
            useDawStore.setState((s) => ({
              tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, devices: ensured.devices } : t)),
            }));
          }
          const lim = getMasterLimiterDevice(useDawStore.getState().tracks);
          if (lim) {
            useDawStore.getState().updateTrackDevice('master', lim.id, {
              enabled: true,
              bypassed: false,
              params: { ...lim.params, targetLufs: -23, ceilingDb: -2.0 },
            });
          }
          toast.success('Master target set to -23 LUFS / -2.0 dBTP');
        },
      },
      {
        id: 'master-dither-off',
        title: 'Master Dither: Off (32-bit Float)',
        subtitle: 'Disable output dithering',
        category: 'master',
        keywords: 'master dither off float',
        run: () => {
          const st = useDawStore.getState();
          const ensured = ensureMasterChainDevices(st.tracks);
          if (ensured.changed) {
            useDawStore.setState((s) => ({
              tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, devices: ensured.devices } : t)),
            }));
          }
          const lim = getMasterLimiterDevice(useDawStore.getState().tracks);
          if (lim) {
            useDawStore.getState().updateTrackDevice('master', lim.id, {
              enabled: true,
              bypassed: false,
              params: { ...lim.params, ditherBits: 0 },
            });
          }
          toast.message('Master dither: Off');
        },
      },
      {
        id: 'master-dither-16',
        title: 'Master Dither: 16-bit',
        subtitle: 'Enable 16-bit output dither for streaming and CD',
        category: 'master',
        keywords: 'master dither 16 bit cd',
        run: () => {
          const st = useDawStore.getState();
          const ensured = ensureMasterChainDevices(st.tracks);
          if (ensured.changed) {
            useDawStore.setState((s) => ({
              tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, devices: ensured.devices } : t)),
            }));
          }
          const lim = getMasterLimiterDevice(useDawStore.getState().tracks);
          if (lim) {
            useDawStore.getState().updateTrackDevice('master', lim.id, {
              enabled: true,
              bypassed: false,
              params: { ...lim.params, ditherBits: 16 },
            });
          }
          toast.message('Master dither: 16-bit');
        },
      },
      {
        id: 'master-dither-24',
        title: 'Master Dither: 24-bit',
        subtitle: 'Enable 24-bit studio mastering dither',
        category: 'master',
        keywords: 'master dither 24 bit studio',
        run: () => {
          const st = useDawStore.getState();
          const ensured = ensureMasterChainDevices(st.tracks);
          if (ensured.changed) {
            useDawStore.setState((s) => ({
              tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, devices: ensured.devices } : t)),
            }));
          }
          const lim = getMasterLimiterDevice(useDawStore.getState().tracks);
          if (lim) {
            useDawStore.getState().updateTrackDevice('master', lim.id, {
              enabled: true,
              bypassed: false,
              params: { ...lim.params, ditherBits: 24 },
            });
          }
          toast.message('Master dither: 24-bit');
        },
      },
      {
        id: 'master-lin-phase',
        title: 'Toggle Master Linear Phase EQ',
        subtitle: 'Switch Master EQ between minimum and linear phase',
        category: 'master',
        keywords: 'master linear phase eq',
        run: () => {
          const st = useDawStore.getState();
          const ensured = ensureMasterChainDevices(st.tracks);
          if (ensured.changed) {
            useDawStore.setState((s) => ({
              tracks: s.tracks.map((t) => (t.id === 'master' ? { ...t, devices: ensured.devices } : t)),
            }));
          }
          const eq = getMasterEqDevice(useDawStore.getState().tracks);
          const next = !Boolean(eq?.params?.linearPhase);
          if (eq) {
            useDawStore.getState().updateTrackDevice('master', eq.id, {
              enabled: true,
              bypassed: false,
              params: { ...eq.params, linearPhase: next },
            });
          }
          toast.message(next ? 'Master Linear Phase On' : 'Master Minimum Phase');
        },
      },
      {
        id: 'master-bypass',
        title: 'Toggle Master Processing Bypass',
        subtitle: 'Bypass or enable Master EQ and limiting',
        category: 'master',
        keywords: 'master bypass eq limiter toggle',
        run: () => {
          const st = useDawStore.getState();
          const master = st.tracks.find((t) => t.id === 'master');
          const devices = master?.devices ?? [];
          const anyActive = devices.some((d) => d.enabled && !d.bypassed);
          for (const d of devices) {
            st.updateTrackDevice('master', d.id, { bypassed: anyActive });
          }
          toast.message(anyActive ? 'Master Processing Bypassed' : 'Master Processing Active');
        },
      },
      {
        id: 'master-polarity',
        title: 'Invert Master Polarity (Ø)',
        subtitle: 'Flip Master bus phase by 180 degrees',
        category: 'master',
        keywords: 'master polarity phase invert flip',
        run: () => {
          const st = useDawStore.getState();
          const master = st.tracks.find((t) => t.id === 'master');
          const inv = Boolean(master?.bus?.polarity);
          st.updateTrackBus('master', { polarity: !inv });
          toast.message(!inv ? 'Master Polarity Inverted' : 'Master Polarity Normal');
        },
      },
      {
        id: 'master-reset',
        title: 'Reset Master Edits',
        subtitle: 'Clear Master devices, EQ, bus, and spatial settings',
        category: 'master',
        keywords: 'master reset flat clear',
        run: () => {
          useDawStore.getState().resetMasterEdits();
          toast.success('Reset Master settings');
        },
      },
    ];

    // TIMING: SNAP OPTIONS
    for (const snap of SNAP_CHOICES) {
      list.push({
        id: `timing-snap-${snap.id}`,
        title: `Grid Snap: ${snap.label}`,
        subtitle: snap.enabled ? `Snap edits and playhead to ${snap.label}` : 'Disable grid snapping',
        category: 'timing',
        keywords: `snap grid quantize ${snap.label} ${snap.id}`,
        run: () => {
          const st = useDawStore.getState();
          st.setSnapToGrid(snap.enabled);
          st.setGridSnap(snap.id);
          toast.message(`Grid snap: ${snap.label}`);
        },
      });
    }

    // TIMING: METERS
    for (const [num, den] of METER_CHOICES) {
      const label = `${num}/${den}`;
      list.push({
        id: `timing-meter-${num}-${den}`,
        title: `Time Signature: ${label}`,
        subtitle: `Switch arrangement meter to ${label}`,
        category: 'timing',
        keywords: `time signature meter ${label}`,
        run: () => {
          useDawStore.getState().setTimeSignature([num, den]);
          toast.message(`Meter set to ${label}`);
        },
      });
    }

    // TIMING: BPM ADJUSTMENTS
    for (const delta of [-10, -5, -1, 1, 5, 10]) {
      const sign = delta > 0 ? '+' : '';
      list.push({
        id: `timing-bpm-${delta}`,
        title: `Tempo ${sign}${delta} BPM`,
        subtitle: `Adjust tempo from ${bpm} to ${Math.max(bpmMin, Math.min(bpmMax, Math.round(bpm + delta)))} BPM`,
        category: 'timing',
        keywords: `bpm tempo speed ${sign}${delta}`,
        run: () => commitBpm(bpm + delta),
      });
    }
    list.push(
      {
        id: 'timing-bpm-half',
        title: 'Half Tempo (÷2)',
        subtitle: `Halve tempo to ${Math.max(bpmMin, Math.round(bpm / 2))} BPM`,
        category: 'timing',
        keywords: 'half tempo bpm slow',
        run: () => commitBpm(bpm / 2),
      },
      {
        id: 'timing-bpm-double',
        title: 'Double Tempo (×2)',
        subtitle: `Double tempo to ${Math.min(bpmMax, Math.round(bpm * 2))} BPM`,
        category: 'timing',
        keywords: 'double tempo bpm fast',
        run: () => commitBpm(bpm * 2),
      },
      {
        id: 'timing-detect-bpm',
        title: 'Detect Tempo & Beat Grid',
        subtitle: 'Analyze active clip for BPM and beat positions',
        category: 'timing',
        keywords: 'detect bpm tempo beats grid analyze mir',
        run: async () => {
          try {
            const st = useDawStore.getState();
            const tr = st.tracks.find((t) => t.id === targetId) ?? st.tracks.find((t) => t.id === 'master');
            const clip = tr?.clips[0];
            const buf =
              clip?.buffer ??
              (tr && clip ? dawEngine.getClipAudioBuffer(tr.id, clip.id) : undefined) ??
              (clip?.url ? await getDecodedAudioBuffer(clip.url, 'high') : undefined);
            if (!buf) {
              toast.info('Select a track with audio to detect tempo');
              return;
            }
            const res = await detectTempoAndBeats(buf);
            const rounded = Math.max(bpmMin, Math.min(bpmMax, Math.round(res.bpm)));
            commitBpm(rounded);
            const beatsPerBar = Math.max(1, st.timeSignature?.[0] ?? 4);
            const beats = res.beatsSec.map((timeSec, idx) => ({
              timeSec,
              bar: Math.floor(idx / beatsPerBar) + 1,
              beat: (idx % beatsPerBar) + 1,
              downbeat: idx % beatsPerBar === 0,
            }));
            const baseScore = st.songScore ?? {
              songId: st.songId || 'local',
              bpm: rounded,
              key: '',
              timeSignature: st.timeSignature,
              durationSec: Math.max(st.duration, buf.duration),
              sections: [],
              chords: [],
              beats: [],
              words: [],
            };
            st.setSongScore({ ...baseScore, bpm: rounded, beats });
            toast.success(`Detected ${rounded} BPM · ${beats.length} beats`);
          } catch (err) {
            console.warn('[palette] detect tempo failed:', err);
            toast.error('Could not detect tempo');
          }
        },
      },
      {
        id: 'timing-detect-key-chords',
        title: 'Detect Key & Chords',
        subtitle: 'Analyze active clip for musical key and chord progression',
        category: 'timing',
        keywords: 'detect key scale chords harmony analyze mir',
        run: async () => {
          try {
            const st = useDawStore.getState();
            const tr = st.tracks.find((t) => t.id === targetId) ?? st.tracks.find((t) => t.id === 'master');
            const clip = tr?.clips[0];
            const buf =
              clip?.buffer ??
              (tr && clip ? dawEngine.getClipAudioBuffer(tr.id, clip.id) : undefined) ??
              (clip?.url ? await getDecodedAudioBuffer(clip.url, 'high') : undefined);
            if (!buf) {
              toast.info('Select a track with audio to detect key');
              return;
            }
            const res = await detectKeyAndChords(buf, st.songScore?.beats?.map((b) => b.timeSec));
            const baseScore = st.songScore ?? {
              songId: st.songId || 'local',
              bpm: st.bpm,
              key: res.label,
              timeSignature: st.timeSignature,
              durationSec: Math.max(st.duration, buf.duration),
              sections: [],
              chords: [],
              beats: [],
              words: [],
            };
            st.setSongScore({
              ...baseScore,
              key: res.label,
              chords: res.chords.map((c) => ({
                chord: c.chord,
                startSec: c.startSec,
                endSec: c.endSec,
                confidence: c.confidence,
              })),
            });
            toast.success(`Detected ${res.label} · ${res.chords.length} chords`);
          } catch (err) {
            console.warn('[palette] detect key/chords failed:', err);
            toast.error('Could not detect key and chords');
          }
        },
      },
      {
        id: 'timing-analyze-melody',
        title: 'Analyze Melody Pitch Contour',
        subtitle: 'Track monophonic vocal or lead pitch across the active clip',
        category: 'timing',
        keywords: 'melody pitch f0 contour vocal analyze mir',
        run: async () => {
          try {
            const st = useDawStore.getState();
            const tr = st.tracks.find((t) => t.id === targetId) ?? st.tracks.find((t) => t.id === 'master');
            const clip = tr?.clips[0];
            const buf =
              clip?.buffer ??
              (tr && clip ? dawEngine.getClipAudioBuffer(tr.id, clip.id) : undefined) ??
              (clip?.url ? await getDecodedAudioBuffer(clip.url, 'high') : undefined);
            if (!buf) {
              toast.info('Select a track with audio to analyze pitch');
              return;
            }
            const res = await extractMelodyF0(buf);
            if (res.medianF0Hz > 0) {
              toast.success(
                `Median pitch ${res.medianF0Hz.toFixed(1)} Hz (${Math.round(res.voicedRatio * 100)}% voiced)`,
              );
            } else {
              toast.info('No pitched melody detected in active clip');
            }
          } catch (err) {
            console.warn('[palette] melody pitch analysis failed:', err);
            toast.error('Could not analyze pitch contour');
          }
        },
      },
      {
        id: 'timing-auto-warp-clip',
        title: 'Auto-Warp Clip to Project Tempo',
        subtitle: 'Detect clip tempo and time-stretch seamlessly to match BPM',
        category: 'timing',
        keywords: 'auto warp stretch tempo follow match bpm',
        run: async () => {
          try {
            const st = useDawStore.getState();
            const tr = st.tracks.find((t) => t.id === targetId) ?? st.tracks.find((t) => t.id !== 'master');
            const clip = tr?.clips[0];
            if (!tr || !clip) {
              toast.info('Select a track with a clip to auto-warp');
              return;
            }
            const buf =
              clip.buffer ??
              dawEngine.getClipAudioBuffer(tr.id, clip.id) ??
              (clip.url ? await getDecodedAudioBuffer(clip.url, 'high') : undefined);
            if (!buf) {
              toast.info('Clip audio is not loaded yet');
              return;
            }
            const detected = await detectTempoAndBeats(buf);
            const targetBpm = st.bpm || bpm || 120;
            const warped = await tempoFollowAudioBuffer(buf, detected.bpm, targetBpm, {
              mode: clip.warpMode ?? 'elastic',
            });
            const applied = await dawEngine.applyAudioBufferToClip(tr.id, clip.id, warped, clip.startTime);
            st.updateClip(tr.id, clip.id, {
              url: applied.url,
              duration: applied.duration,
              buffer: warped,
              warpMode: clip.warpMode ?? 'elastic',
            });
            toast.success(`Auto-warped ${Math.round(detected.bpm)} -> ${Math.round(targetBpm)} BPM`);
          } catch (err) {
            console.warn('[palette] auto-warp clip failed:', err);
            toast.error('Could not auto-warp clip');
          }
        },
      },
      {
        id: 'timing-slice-transients',
        title: 'Slice Clip Transients',
        subtitle: 'Place warp anchors on detected rhythmic transients',
        category: 'timing',
        keywords: 'slice transients warp markers pins rhythm',
        run: async () => {
          try {
            const st = useDawStore.getState();
            const tr = st.tracks.find((t) => t.id === targetId) ?? st.tracks.find((t) => t.id !== 'master');
            const clip = tr?.clips[0];
            if (!tr || !clip) {
              toast.info('Select a track with a clip to slice transients');
              return;
            }
            const buf =
              clip.buffer ??
              dawEngine.getClipAudioBuffer(tr.id, clip.id) ??
              (clip.url ? await getDecodedAudioBuffer(clip.url, 'high') : undefined);
            if (!buf) {
              toast.info('Clip audio is not loaded yet');
              return;
            }
            const slices = detectTransientSlices(buf);
            const markers = slices.slice(0, 64).map((tSec, idx) => ({
              id: `tr-${idx}-${Math.round(tSec * 1000)}`,
              sourceSec: Number(((clip.offset || 0) + tSec).toFixed(4)),
              timelineSec: Number(((clip.startTime || 0) + tSec).toFixed(4)),
            }));
            const nextMode = clip.warpMode ?? 'sliced';
            st.setClipWarpMarkers(tr.id, clip.id, markers);
            st.setClipWarpMode(tr.id, clip.id, nextMode);
            dspHost.setClipWarpMarkers(tr.id, clip.id, markers, nextMode);
            toast.success(`Marked ${markers.length} transient warp pins`);
          } catch (err) {
            console.warn('[palette] slice transients failed:', err);
            toast.error('Could not slice clip transients');
          }
        },
      },
    );

    // STOCK FX DEVICES
    for (const dev of STOCK_DEVICES) {
      list.push({
        id: `device-${dev.kind}`,
        title: `Insert ${dev.name}`,
        subtitle: dev.desc,
        category: 'devices',
        keywords: `insert add fx device ${dev.kind} ${dev.name}`,
        run: () => {
          useDawStore.getState().addTrackDevice(targetId, dev.kind);
          useDawStore.getState().setActiveWorkbenchTab('fx');
          onOpenTool('dsp');
          toast.success(`Inserted ${dev.name}`);
        },
      });
    }

    // BUILT-IN STUDIO PLUGINS (23)
    for (const plugin of BUILTIN_PLUGINS) {
      list.push({
        id: `plugin-${plugin.id}`,
        title: `Load Plugin: ${plugin.name}`,
        subtitle: plugin.desc,
        category: 'plugins',
        keywords: `plugin insert fx ${plugin.name} ${plugin.desc}`,
        run: () => insertPlugin(plugin.id, plugin.name),
      });
    }

    // DYNAMIC TRACK FOCUS
    for (const tr of tracks) {
      if (tr.id === tr.activeTakeId) continue;
      list.push({
        id: `focus-track-${tr.id}`,
        title: `Focus Track: ${tr.name}`,
        subtitle: `Select ${tr.name} lane for editing and FX`,
        category: 'tracks',
        keywords: `focus select track lane ${tr.name} ${tr.type}`,
        run: () => onSelectTrack(tr.id),
      });
    }

    // DYNAMIC SECTION JUMPS
    if (songScore?.sections?.length) {
      for (const sec of songScore.sections) {
        list.push({
          id: `jump-sec-${sec.id}`,
          title: `Jump to ${sec.label}`,
          subtitle: `Seek playhead to ${sec.startSec.toFixed(1)}s`,
          category: 'transport',
          keywords: `jump marker section seek ${sec.label}`,
          run: () => {
            dawEngine.seek(sec.startSec);
            useDawStore.getState().setPlayhead(sec.startSec, true);
          },
        });
      }
    }

    return list;
  }, [
    bpm,
    bpmMax,
    bpmMin,
    commitBpm,
    duration,
    insertPlugin,
    onAddTrack,
    onCopy,
    onCut,
    onDelete,
    onIsolateStems,
    onOpenBranches,
    onOpenCommit,
    onOpenExport,
    onOpenLive,
    onOpenShortcuts,
    onOpenTool,
    onPaste,
    onRedo,
    onReturnToZero,
    onRevertAll,
    onSelectTask,
    onSelectTrack,
    onStop,
    onToggleLoop,
    onTogglePlay,
    onUndo,
    selectedTrackId,
    songScore?.sections,
    tracks,
  ]);

  const filtered = useMemo(() => {
    const tokens = query
      .trim()
      .toLowerCase()
      .split(' ')
      .filter((t) => t.length > 0);
    const scoped = category === 'all' ? items : items.filter((item) => item.category === category);
    if (tokens.length === 0) return scoped;
    const ranked: Array<{ item: Item; score: number }> = [];
    for (const item of scoped) {
      const s = scoreItem(item, tokens);
      if (s > 0) ranked.push({ item, score: s });
    }
    ranked.sort((a, b) => b.score - a.score);
    return ranked.map((r) => r.item);
  }, [category, items, query]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / perPage));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const pageItems = useMemo(
    () => filtered.slice(safePage * perPage, (safePage + 1) * perPage),
    [filtered, perPage, safePage],
  );

  useEffect(() => {
    setPage(0);
    setActiveIndex(0);
  }, [query, category]);

  useEffect(() => {
    if (activeIndex >= pageItems.length) {
      setActiveIndex(Math.max(0, pageItems.length - 1));
    }
  }, [activeIndex, pageItems.length]);

  const executeItem = useCallback(
    (item: Item | undefined) => {
      if (!item) return;
      onClose();
      void Promise.resolve(item.run()).catch((err) => {
        console.warn('[palette] Command execution failed:', err);
        toast.error('Could not run command');
      });
    },
    [onClose],
  );

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (pageItems.length === 0) return;
        if (activeIndex + 1 < pageItems.length) {
          setActiveIndex(activeIndex + 1);
        } else if (safePage + 1 < totalPages) {
          setPage(safePage + 1);
          setActiveIndex(0);
        } else {
          setPage(0);
          setActiveIndex(0);
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (pageItems.length === 0) return;
        if (activeIndex > 0) {
          setActiveIndex(activeIndex - 1);
        } else if (safePage > 0) {
          setPage(safePage - 1);
          setActiveIndex(perPage - 1);
        } else {
          setPage(totalPages - 1);
          setActiveIndex(Math.max(0, filtered.length - (totalPages - 1) * perPage - 1));
        }
        return;
      }
      if (e.key === 'PageDown' && safePage + 1 < totalPages) {
        e.preventDefault();
        setPage(safePage + 1);
        setActiveIndex(0);
        return;
      }
      if (e.key === 'PageUp' && safePage > 0) {
        e.preventDefault();
        setPage(safePage - 1);
        setActiveIndex(0);
        return;
      }
      if (e.key === 'Enter' && pageItems[activeIndex]) {
        e.preventDefault();
        executeItem(pageItems[activeIndex]);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeIndex, executeItem, filtered.length, isOpen, onClose, pageItems, perPage, safePage, totalPages]);

  if (!isOpen) return null;

  return (
    <div
      className="c1-palette-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="c1-palette-card"
        role="dialog"
        aria-modal="true"
        aria-label="Command Palette"
      >
        <div className="c1-palette-head">
          <Search size={14} className="c1-palette-search-ico" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            className="c1-palette-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Type a command, device, or plugin…"
            aria-label="Search studio commands"
          />
          {isMobile && (
            <select
              className="c1-palette-cat-select"
              aria-label="Command category"
              value={category}
              onChange={(e) => setCategory(e.target.value as Category)}
            >
              {CATEGORIES.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.label}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="c1-palette-close"
            onClick={onClose}
            aria-label="Close command palette"
          >
            <X size={15} />
          </button>
        </div>

        {!isMobile && (
          <div className="c1-palette-cats" role="tablist" aria-label="Command categories">
            {CATEGORIES.map((cat) => (
              <button
                key={cat.id}
                type="button"
                role="tab"
                aria-selected={category === cat.id}
                className={`c1-palette-cat-btn ${category === cat.id ? 'active' : ''}`}
                onClick={() => setCategory(cat.id)}
              >
                {cat.label}
              </button>
            ))}
          </div>
        )}

        <div className="c1-palette-list" role="listbox" aria-label="Matching commands">
          {pageItems.length === 0 ? (
            <div className="c1-palette-empty">No matching commands</div>
          ) : (
            pageItems.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className={`c1-palette-row ${idx === activeIndex ? 'is-active' : ''}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => executeItem(item)}
              >
                <span className="c1-palette-row-main">
                  <span className="c1-palette-row-title">{item.title}</span>
                  <span className="c1-palette-row-sub">{item.subtitle}</span>
                </span>
                <span className="c1-palette-row-meta">
                  <span className="c1-palette-row-cat">{item.category.toUpperCase()}</span>
                  {item.shortcut && <kbd className="c1-palette-kbd">{item.shortcut}</kbd>}
                </span>
              </button>
            ))
          )}
        </div>

        <div className="c1-palette-foot">
          <span className="c1-palette-count">
            {filtered.length} / {items.length} commands
          </span>
          <span className="c1-palette-hint">↑↓ Navigate · ↵ Run · Esc Close</span>
          <div className="c1-palette-pager">
            <button
              type="button"
              className="c1-palette-page-btn"
              disabled={safePage <= 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              aria-label="Previous commands page"
            >
              <ChevronLeft size={14} />
            </button>
            <span className="c1-palette-page-num">
              {safePage + 1}/{totalPages}
            </span>
            <button
              type="button"
              className="c1-palette-page-btn"
              disabled={safePage + 1 >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              aria-label="Next commands page"
            >
              <ChevronRight size={14} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
