import { DEFAULT_FX, isSectionEditModified, type SectionEditRegion } from '../types';
import type { EngineContext } from './context';
import type { TrackGraph } from './graph';

export interface SectionAudioNodes {
  id: string;
  region: { start: number; end: number };
  volume: number;
  pan: number;
  wetGateGain: number;
  fx: SectionEditRegion['fx'];
  disposed: boolean;
}

export class SectionController {
  public sectionNodesMap = new Map<string, SectionAudioNodes>();

  constructor(
    private readonly ctx: EngineContext,
    private readonly graph: TrackGraph,
  ) {}

  public disposeSectionNodes(): void {
    for (const sec of this.sectionNodesMap.values()) {
      sec.disposed = true;
    }
    this.sectionNodesMap.clear();
  }

  public applySectionGateAtTime(secPos: number, sectionEdits?: SectionEditRegion[]): void {
    const masterNodes = this.graph.getTrackNodes('master');
    const activeEdits = (sectionEdits ?? []).filter(
      (e) => isSectionEditModified(e) && e.region.end > e.region.start + 0.01,
    );
    if (activeEdits.length === 0 || this.sectionNodesMap.size === 0) {
      if (masterNodes) masterNodes.dryGateGain = 1;
      for (const sec of this.sectionNodesMap.values()) {
        sec.wetGateGain = 0;
      }
      return;
    }
    const activeMatch = activeEdits.find((e) => secPos >= e.region.start && secPos < e.region.end);
    if (masterNodes) {
      masterNodes.dryGateGain = activeMatch ? 0 : 1;
    }
    for (const [id, sec] of this.sectionNodesMap.entries()) {
      const isThis = Boolean(activeMatch && activeMatch.id === id);
      sec.wetGateGain = isThis ? 1 : 0;
      if (isThis) {
        this.ctx.host.setTrackMixer('master', {
          volume: sec.volume,
          pan: sec.pan,
        });
      }
    }
    if (!activeMatch && masterNodes) {
      this.ctx.host.setTrackMixer('master', {
        volume: masterNodes.volumeLinear,
        pan: masterNodes.pan,
      });
    }
  }

  public syncSectionEdits(sectionEdits: SectionEditRegion[] = []): void {
    const activeEdits = sectionEdits
      .filter((e) => isSectionEditModified(e) && e.region.end > e.region.start + 0.01)
      .sort((a, b) => a.region.start - b.region.start);

    const activeIds = new Set(activeEdits.map((e) => e.id));
    for (const [id, sec] of [...this.sectionNodesMap.entries()]) {
      if (!activeIds.has(id)) {
        sec.disposed = true;
        this.sectionNodesMap.delete(id);
      }
    }

    for (const edit of activeEdits) {
      this.sectionNodesMap.set(edit.id, {
        id: edit.id,
        region: { ...edit.region },
        volume: edit.volume ?? 1.0,
        pan: edit.pan ?? 0,
        wetGateGain: 0,
        fx: edit.fx ? structuredClone(edit.fx) : structuredClone(DEFAULT_FX),
        disposed: false,
      });
    }

    // Push sample-accurate section volume automation to WASM host
    if (activeEdits.length > 0) {
      const points: Array<{ id: string; time: number; value: number }> = [{ id: 'sec-0', time: 0, value: 0.5 }];
      for (const edit of activeEdits) {
        const normVol = Math.max(0, Math.min(1, (edit.volume ?? 1.0) / 2.0));
        points.push(
          { id: `${edit.id}-pre`, time: Math.max(0, edit.region.start - 0.01), value: 0.5 },
          { id: `${edit.id}-in`, time: edit.region.start, value: normVol },
          { id: `${edit.id}-out`, time: Math.max(edit.region.start, edit.region.end - 0.01), value: normVol },
          { id: `${edit.id}-post`, time: edit.region.end, value: 0.5 },
        );
      }
      this.ctx.host.setAutomationLane({
        id: '__section_vol__',
        trackId: 'master',
        param: 'volume',
        mode: 'read',
        visible: false,
        trimOffset: 0,
        points,
      });
    } else {
      this.ctx.host.clearAutomation('master', 'volume');
    }

    this.applySectionGateAtTime(this.ctx.host.getPlayhead(), activeEdits);
  }

  public level(trackId: string, _currentTime: number): number {
    return this.ctx.host.getTrackLevelDb(trackId);
  }
}
