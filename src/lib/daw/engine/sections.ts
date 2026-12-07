import * as Tone from 'tone';
import { DEFAULT_FX, isSectionEditModified, type SectionEditRegion } from '../types';
import type { EngineContext } from './context';
import type { FxChainContainer, TrackAudioNodes, TrackGraph } from './graph';

export interface SectionAudioNodes extends FxChainContainer {
  input: Tone.Gain;
  volume: Tone.Volume;
  wetGate: Tone.Gain;
  meter: Tone.Meter;
}

function setGainSafe(gainParam: any, target: number, rampSec: number, now: number): void {
  if (!gainParam) return;
  if (typeof gainParam.cancelScheduledValues === 'function') {
    gainParam.cancelScheduledValues(now);
  }
  if (typeof gainParam.rampTo === 'function') {
    gainParam.rampTo(target, rampSec);
  } else if (typeof gainParam.setValueAtTime === 'function') {
    gainParam.setValueAtTime(target, now);
  } else if ('value' in gainParam) {
    gainParam.value = target;
  }
}

export class SectionController {
  public sectionNodesMap = new Map<string, SectionAudioNodes>();
  public sectionScheduleIds: number[] = [];

  constructor(
    private readonly ctx: EngineContext,
    private readonly graph: TrackGraph,
  ) {}

  private ensureMasterSectionNodes(
    masterNodes: TrackAudioNodes,
    sectionEdit: SectionEditRegion,
  ): SectionAudioNodes {
    const existing = this.sectionNodesMap.get(sectionEdit.id);
    if (existing) return existing;
    const fxConfig = sectionEdit.fx || DEFAULT_FX;
    const input = new Tone.Gain(1.0);
    const eq = new Tone.EQ3({
      low: fxConfig.eq.enabled ? fxConfig.eq.low : 0,
      mid: fxConfig.eq.enabled ? fxConfig.eq.mid : 0,
      high: fxConfig.eq.enabled ? fxConfig.eq.high : 0,
    });
    const filter = new Tone.Filter({
      frequency: fxConfig.filter.enabled ? fxConfig.filter.cutoff : 20000,
      type: fxConfig.filter.type,
      Q: fxConfig.filter.resonance,
    });
    const sectionGain = new Tone.Gain(1.0);
    const panner = new Tone.Panner(sectionEdit.pan ?? 0);
    const volLinear = Math.max(0.0001, sectionEdit.volume ?? 1.0);
    const volume = new Tone.Volume(Tone.gainToDb(volLinear));
    volume.mute = (sectionEdit.volume ?? 1.0) <= 0.001;
    const wetGate = new Tone.Gain(0.0);
    const meter = new Tone.Meter({ smoothing: 0.8 });

    const busDest = this.ctx.ensureMasterBus();
    (masterNodes.source ?? masterNodes.input).connect(input);
    input.chain(eq, filter, sectionGain);
    panner.chain(volume, wetGate, busDest);
    volume.connect(meter);

    const sec: SectionAudioNodes = {
      input,
      eq,
      filter,
      sectionGain,
      spatialState: fxConfig.spatial ? { ...fxConfig.spatial } : { ...DEFAULT_FX.spatial },
      panner,
      volume,
      wetGate,
      meter,
    };
    this.graph.syncTrackFxChain(sec, fxConfig);
    this.sectionNodesMap.set(sectionEdit.id, sec);
    return sec;
  }

  private disposeSingleSectionNode(id: string, sec: SectionAudioNodes): void {
    this.graph.clearReverbTimer(`__section__:${id}`);
    this.sectionNodesMap.delete(id);
    try { sec.input.dispose(); } catch {}
    try { sec.eq.dispose(); } catch {}
    try { sec.filter.dispose(); } catch {}
    try { sec.sectionGain?.dispose(); } catch {}
    try { sec.distortion?.dispose(); } catch {}
    try { sec.chorus?.dispose(); } catch {}
    try { sec.delay?.dispose(); } catch {}
    try { sec.reverb?.dispose(); } catch {}
    try { sec.compressor?.dispose(); } catch {}
    try { sec.panner3d?.dispose(); } catch {}
    try { sec.panner.dispose(); } catch {}
    try { sec.volume.dispose(); } catch {}
    try { sec.wetGate.dispose(); } catch {}
    try { sec.meter.dispose(); } catch {}
  }

  public disposeSectionNodes(transport?: ReturnType<typeof Tone.getTransport>): void {
    const activeTransport = transport ?? (this.ctx.isToneReady ? Tone.getTransport?.() : undefined);
    for (const id of this.sectionScheduleIds) activeTransport?.clear?.(id);
    this.sectionScheduleIds = [];
    for (const [id, sec] of [...this.sectionNodesMap.entries()]) {
      this.disposeSingleSectionNode(id, sec);
    }
  }

  public applySectionGateAtTime(secPos: number, sectionEdits?: SectionEditRegion[]): void {
    if (!this.ctx.isToneReady) return;
    const masterNodes = this.graph.getTrackNodes('master');
    const activeEdits = (sectionEdits ?? []).filter(
      (e) => isSectionEditModified(e) && e.region.end > e.region.start + 0.01,
    );
    const now = typeof Tone.now === 'function' ? Tone.now() : 0;
    if (activeEdits.length === 0 || this.sectionNodesMap.size === 0) {
      setGainSafe(masterNodes?.dryGate?.gain, 1, 0.015, now);
      for (const sec of this.sectionNodesMap.values()) {
        setGainSafe(sec.wetGate.gain, 0, 0.015, now);
      }
      return;
    }
    const activeMatch = activeEdits.find((e) => secPos >= e.region.start && secPos < e.region.end);
    setGainSafe(masterNodes?.dryGate?.gain, activeMatch ? 0 : 1, 0.015, now);
    for (const [id, sec] of this.sectionNodesMap.entries()) {
      const isThis = Boolean(activeMatch && activeMatch.id === id);
      setGainSafe(sec.wetGate.gain, isThis ? 1 : 0, 0.015, now);
    }
  }

  public syncSectionEdits(sectionEdits: SectionEditRegion[] = []): void {
    if (!this.ctx.isToneReady) return;
    const transport = Tone.getTransport?.();
    for (const id of this.sectionScheduleIds) transport?.clear?.(id);
    this.sectionScheduleIds = [];

    const activeEdits = sectionEdits
      .filter((e) => isSectionEditModified(e) && e.region.end > e.region.start + 0.01)
      .sort((a, b) => a.region.start - b.region.start);

    const activeIds = new Set(activeEdits.map((e) => e.id));
    for (const [id, sec] of [...this.sectionNodesMap.entries()]) {
      if (!activeIds.has(id)) {
        this.disposeSingleSectionNode(id, sec);
      }
    }

    const masterNodes = this.graph.getTrackNodes('master');
    const now = typeof Tone.now === 'function' ? Tone.now() : 0;
    if (activeEdits.length === 0) {
      if (masterNodes?.dryGate) {
        if (this.ctx.offline) {
          masterNodes.dryGate.gain.setValueAtTime?.(1, 0);
        } else {
          setGainSafe(masterNodes.dryGate.gain, 1, 0.015, now);
        }
      }
      return;
    }

    const ensuredMaster = masterNodes ?? this.graph.getOrCreateTrackNodes('master');
    const dryGate = ensuredMaster.dryGate;
    const RAMP = this.ctx.offline ? 0.005 : 0.01;

    for (const edit of activeEdits) {
      const sec = this.ensureMasterSectionNodes(ensuredMaster, edit);
      const fx = edit.fx || DEFAULT_FX;
      this.graph.applyFxParamsToNodes(sec, fx, `__section__:${edit.id}`);

      const volLinear = Math.max(0, Math.min(2.0, edit.volume ?? 1.0));
      const targetDb = Tone.gainToDb(Math.max(0.0001, volLinear));
      if (this.ctx.offline) {
        sec.volume.volume.setValueAtTime?.(targetDb, 0);
        sec.panner.pan.setValueAtTime?.(edit.pan ?? 0, 0);
      } else {
        sec.volume.volume.rampTo?.(targetDb, 0.03);
        sec.panner.pan.rampTo?.(edit.pan ?? 0, 0.03);
      }
      sec.volume.mute = volLinear <= 0.001;
    }

    const dryMutedIntervals: { start: number; end: number }[] = [];
    for (const edit of activeEdits) {
      const last = dryMutedIntervals[dryMutedIntervals.length - 1];
      if (last && edit.region.start <= last.end + 0.02) {
        last.end = Math.max(last.end, edit.region.end);
      } else {
        dryMutedIntervals.push({ start: edit.region.start, end: edit.region.end });
      }
    }

    if (this.ctx.offline) {
      const startsMutedAtZero = dryMutedIntervals[0] && dryMutedIntervals[0].start <= 0.002;
      dryGate?.gain.setValueAtTime?.(startsMutedAtZero ? 0 : 1, 0);
      for (const interval of dryMutedIntervals) {
        if (interval.start > 0.002) {
          dryGate?.gain.setValueAtTime?.(1, interval.start);
          dryGate?.gain.linearRampToValueAtTime?.(0, interval.start + RAMP);
        }
        dryGate?.gain.setValueAtTime?.(0, Math.max(interval.start + RAMP, interval.end - RAMP));
        dryGate?.gain.linearRampToValueAtTime?.(1, interval.end);
      }

      for (const edit of activeEdits) {
        const sec = this.sectionNodesMap.get(edit.id);
        if (!sec) continue;
        const { start, end } = edit.region;
        if (start <= 0.002) {
          sec.wetGate.gain.setValueAtTime?.(1, 0);
        } else {
          sec.wetGate.gain.setValueAtTime?.(0, 0);
          sec.wetGate.gain.setValueAtTime?.(0, start);
          sec.wetGate.gain.linearRampToValueAtTime?.(1, start + RAMP);
        }
        sec.wetGate.gain.setValueAtTime?.(1, Math.max(start + RAMP, end - RAMP));
        sec.wetGate.gain.linearRampToValueAtTime?.(0, end);
      }
      return;
    }

    if (typeof transport?.schedule === 'function') {
      for (const interval of dryMutedIntervals) {
        this.sectionScheduleIds.push(
          transport.schedule((time) => {
            if (dryGate) {
              dryGate.gain.setValueAtTime?.(1, time);
              dryGate.gain.linearRampToValueAtTime?.(0, time + RAMP);
            }
          }, interval.start),
          transport.schedule((time) => {
            if (dryGate) {
              dryGate.gain.setValueAtTime?.(0, time);
              dryGate.gain.linearRampToValueAtTime?.(1, time + RAMP);
            }
          }, interval.end),
        );
      }

      for (const edit of activeEdits) {
        const sec = this.sectionNodesMap.get(edit.id);
        if (!sec) continue;
        const { start, end } = edit.region;
        this.sectionScheduleIds.push(
          transport.schedule((time) => {
            sec.wetGate.gain.setValueAtTime?.(0, time);
            sec.wetGate.gain.linearRampToValueAtTime?.(1, time + RAMP);
          }, start),
          transport.schedule((time) => {
            sec.wetGate.gain.setValueAtTime?.(1, time);
            sec.wetGate.gain.linearRampToValueAtTime?.(0, time + RAMP);
          }, end),
        );
      }
    }

    this.applySectionGateAtTime(transport?.seconds ?? 0, activeEdits);
  }

  public level(trackId: string, currentTime: number): number {
    if (trackId === 'master' && this.sectionNodesMap.size > 0) {
      const edits = this.ctx.session.getState().sectionEdits;
      const activeEdit = edits.find(
        (e) => isSectionEditModified(e) && currentTime >= e.region.start && currentTime <= e.region.end,
      );
      if (activeEdit) {
        const wetVal = this.sectionNodesMap.get(activeEdit.id)?.meter.getValue();
        if (typeof wetVal === 'number') return wetVal;
      }
    }
    const value = this.graph.getTrackNodes(trackId)?.meter.getValue();
    return typeof value === 'number' ? value : -Infinity;
  }
}
