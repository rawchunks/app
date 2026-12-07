import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Drum,
  History,
  Plus,
  Sliders,
  Terminal,
} from 'lucide-react';
import { useDawStore } from '@/lib/daw/store';
import {
  isSectionEditFxModified,
  isSectionEditMixerModified,
  isTrackFxModified,
  isTrackMixerModified,
  isTrackSynthModified,
} from '@/lib/daw/types';
import { useSize } from '@/hooks/use-viewport';
import { prepareViews, useGuideOwner } from '@/components/guide/owners';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import { Strudel } from './code';
import { Drums } from './drums';
import { HistoryPanel } from './history';
import { Key, Keys } from './keys';
import { Mixer } from './mixer';
import { Preview, type ManualToolId } from './preview';
import { Rack } from './rack';
import { Sampler } from './sampler';

export type { ManualToolId };
export type ManualToolTab = ManualToolId;
export type ActiveTool = ManualToolId | 'studio' | null;

export interface ToolboxProps {
  activeTool: ActiveTool;
  onSelectTool: (tool: ActiveTool) => void;
  selectedTrackId: string;
  onSelectTrack?: (trackId: string) => void;
  onMobileFocus?: () => void;
}

export const Toolbox: React.FC<ToolboxProps> = ({
  activeTool,
  onSelectTool,
  selectedTrackId,
  onSelectTrack,
  onMobileFocus,
}) => {
  const songId = useDawStore((s) => s.songId);
  const tracks = useDawStore((s) => s.tracks);
  const takes = useDawStore((s) => s.takes);
  const commits = useDawStore((s) => s.commits);
  const sectionEdits = useDawStore((s) => s.sectionEdits);

  const resolvedActiveTool: ManualToolId =
    activeTool && activeTool !== 'studio' ? activeTool : 'dsp';

  const [mruTool, setMruTool] = useState<ManualToolId>('mixer');
  const prevToolRef = useRef<ManualToolId>(resolvedActiveTool);
  const [isOverflowOpen, setIsOverflowOpen] = useState(false);
  const overflowBtnRef = useRef<HTMLButtonElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const { width: dockWidth } = useSize(dockRef);

  useEffect(() => {
    if (resolvedActiveTool !== prevToolRef.current) {
      setMruTool(prevToolRef.current);
      prevToolRef.current = resolvedActiveTool;
    }
  }, [resolvedActiveTool]);

  const [historyTab, setHistoryTab] = useState<'takes' | 'commits'>('takes');
  const [displayTakeId, setDisplayTakeId] = useState<string | null>(null);
  const [selectedCommitId, setSelectedCommitId] = useState<string | null>(null);

  // Preserve drafts, decoded samples and the selected FX module for this project.
  const [visitedDraftTools, setVisitedDraftTools] = useState<string[]>([]);
  useEffect(() => {
    if (
      resolvedActiveTool === 'strudel' ||
      resolvedActiveTool === 'sample' ||
      resolvedActiveTool === 'dsp'
    ) {
      setVisitedDraftTools((previous) =>
        previous.includes(resolvedActiveTool) ? previous : [...previous, resolvedActiveTool],
      );
    }
  }, [resolvedActiveTool]);

  const selectedTrack = tracks.find((t) => t.id === selectedTrackId) || tracks[0];

  const isMixerDirty =
    tracks.some((t) => isTrackMixerModified(t)) ||
    sectionEdits.some((e) => isSectionEditMixerModified(e));
  const isDspDirty =
    tracks.some((t) => isTrackFxModified(t)) ||
    sectionEdits.some((e) => isSectionEditFxModified(e));
  const isKeysDirty = tracks.some((t) => t.type === 'pianoroll' && isTrackSynthModified(t));
  const isDrumsDirty = tracks.some((t) => t.type === 'sequencer' && isTrackSynthModified(t));
  const isStrudelDirty = tracks.some((t) => t.type === 'strudel' && isTrackSynthModified(t));

  const manualTools: Array<{
    id: ManualToolId;
    label: string;
    meta: string;
    desc: string;
    icon: React.ComponentType<{ size?: number }>;
    className: string;
    dirty: boolean;
  }> = [
    {
      id: 'dsp',
      label: 'FX',
      meta: 'SCULPT+EQ',
      desc: 'Wave-Design, Peak-Sculpt, Parametric EQ, Compression & Spatial FX',
      icon: Activity,
      className: 'tab-dsp',
      dirty: isDspDirty,
    },
    {
      id: 'mixer',
      label: 'MIXER',
      meta: `${tracks.length} CH`,
      desc: 'Multitrack faders, stereo pan, mute & solo console',
      icon: Sliders,
      className: 'tab-mixer',
      dirty: isMixerDirty,
    },
    {
      id: 'keys',
      label: 'KEYS',
      meta: 'MIDI',
      desc: 'Polyphonic piano roll MIDI composer & note editor',
      icon: Key,
      className: 'tab-keys',
      dirty: isKeysDirty,
    },
    {
      id: 'drums',
      label: 'DRUMS',
      meta: '16-STEP',
      desc: '16-step polyphonic drum pattern sequencer',
      icon: Drum,
      className: 'tab-drums',
      dirty: isDrumsDirty,
    },
    {
      id: 'strudel',
      label: 'CODE',
      meta: 'PATTERN',
      desc: 'Write live patterns or generate playable synth and drum code from text',
      icon: Terminal,
      className: 'tab-strudel',
      dirty: isStrudelDirty,
    },
    {
      id: 'sample',
      label: 'SAMPLE',
      meta: 'AUDIO',
      desc: 'Import and slice external audio samples into stems',
      icon: Plus,
      className: 'tab-sample',
      dirty: false,
    },
    {
      id: 'history',
      label: 'HISTORY',
      meta: `${takes.length}·${commits.length}`,
      desc: `Session takes (${takes.length}) and saved snapshots (${commits.length})`,
      icon: History,
      className: 'tab-history',
      dirty: false,
    },
  ];

  const mruToolDef =
    manualTools.find((t) => t.id === mruTool && t.id !== resolvedActiveTool) ||
    manualTools.find((t) => t.id !== resolvedActiveTool) ||
    manualTools[1];

  const dockCandidates = manualTools.filter(
    (t) => t.id !== mruToolDef.id && t.id !== resolvedActiveTool,
  );
  const visibleDockCount = dockWidth > 0 && dockWidth < 340 ? 1 : 2;
  const primaryDockTools = dockCandidates.slice(0, visibleDockCount);
  const overflowDockTools = dockCandidates.slice(visibleDockCount);

  const guideView = { isOverflowOpen, historyTab, selectedCommitId, displayTakeId };
  const guideViewRef = useRef(guideView);
  guideViewRef.current = guideView;

  useGuideOwner({
    id: 'toolbox',
    scope: songId ?? 'loading',
    handles: (step) => ['E5', 'T3', 'H3'].includes(step.id),
    prepare: ({ step, bind }) => {
      const takeId = bind('take', takes.find((take) => take.id === selectedTrackId)?.id ?? takes[0]?.id);
      const commitId = bind('snapshot', selectedCommitId ?? commits[0]?.id);
      const result = prepareViews(
        guideView,
        () => guideViewRef.current,
        {
          isOverflowOpen: setIsOverflowOpen,
          historyTab: setHistoryTab,
          selectedCommitId: setSelectedCommitId,
          displayTakeId: setDisplayTakeId,
        },
        {
          isOverflowOpen: step.id === 'E5',
          ...(step.id === 'T3'
            ? { historyTab: 'takes' as const, displayTakeId: takeId ?? null }
            : step.id === 'H3'
              ? { historyTab: 'commits' as const, selectedCommitId: commitId ?? null }
              : {}),
        },
      );
      if (step.id === 'T3' && !takeId) {
        return { ...result, target: 'history.takes-empty', description: 'AI edits appear here when they finish.' };
      }
      if (step.id === 'H3' && !commitId) {
        return { ...result, target: 'history.snapshots-empty', description: 'Saved snapshots appear here.' };
      }
      return {
        ...result,
        entity: step.id === 'T3' ? takeId : step.id === 'H3' ? commitId : undefined,
        focus: step.id === 'H3' ? '[data-guide="history.restore"]' : undefined,
      };
    },
  });

  const handlePickTool = (id: ManualToolId) => {
    onSelectTool(id);
    setIsOverflowOpen(false);
    if (onMobileFocus) onMobileFocus();
  };

  return (
    <section aria-label="Manual Editing Toolbox" className="toolbox-bento-card">
      <div className="toolbox-bento-body">
        <div className="toolbox-selected-tool-body">
          {(resolvedActiveTool === 'dsp' || visitedDraftTools.includes('dsp')) && (
            <div hidden={resolvedActiveTool !== 'dsp'} inert={resolvedActiveTool !== 'dsp'}>
              <Rack track={selectedTrack} active={resolvedActiveTool === 'dsp'} />
            </div>
          )}
          {resolvedActiveTool === 'mixer' && <Mixer />}
          {resolvedActiveTool === 'keys' && <Keys track={selectedTrack} />}
          {resolvedActiveTool === 'drums' && <Drums track={selectedTrack} />}
          {(resolvedActiveTool === 'strudel' || visitedDraftTools.includes('strudel')) && (
            <div hidden={resolvedActiveTool !== 'strudel'} inert={resolvedActiveTool !== 'strudel'}>
              <Strudel track={selectedTrack} active={resolvedActiveTool === 'strudel'} />
            </div>
          )}
          {(resolvedActiveTool === 'sample' || visitedDraftTools.includes('sample')) && (
            <div hidden={resolvedActiveTool !== 'sample'} inert={resolvedActiveTool !== 'sample'}>
              <Sampler
                active={resolvedActiveTool === 'sample'}
                onImportComplete={() => handlePickTool('dsp')}
              />
            </div>
          )}
          {resolvedActiveTool === 'history' && (
            <HistoryPanel
              selectedTrackId={selectedTrackId}
              onSelectTrack={onSelectTrack}
              historyTab={historyTab}
              onTabChange={setHistoryTab}
              displayTakeId={displayTakeId}
              selectedCommitId={selectedCommitId}
              onSelectCommitId={setSelectedCommitId}
            />
          )}
        </div>

        <div
          ref={dockRef}
          className="toolbox-bottom-dock"
          role="tablist"
          aria-label="Manual Tool Selector"
        >
          <Tooltip title={`Swap to ${mruToolDef.label}`} description={mruToolDef.desc}>
            <button
              type="button"
              className={`toolbox-mru-preview-btn ${mruToolDef.dirty ? 'is-dirty' : ''}`}
              onClick={() => handlePickTool(mruToolDef.id)}
              aria-label={`Switch to recent tool ${mruToolDef.label}`}
            >
              <div className="toolbox-mru-meta">
                <span className="toolbox-mru-label">{mruToolDef.label}</span>
                {mruToolDef.dirty && (
                  <span className="toolbox-tab-dirty-dot" aria-label="Modified" />
                )}
              </div>
              <div className="toolbox-mru-graphic">
                <Preview toolId={mruToolDef.id} />
              </div>
            </button>
          </Tooltip>

          {primaryDockTools.map((tool) => {
            const Icon = tool.icon;
            const isActive = resolvedActiveTool === tool.id;
            return (
              <Tooltip key={tool.id} title={tool.label} description={tool.desc}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className={`toolbox-dock-tool-btn ${tool.className} ${isActive ? 'active' : ''} ${tool.dirty ? 'is-dirty' : ''}`}
                  onClick={() => handlePickTool(tool.id)}
                >
                  <Icon size={14} />
                  <span className="toolbox-dock-tool-label">{tool.label}</span>
                  {tool.dirty && <span className="toolbox-tab-dirty-dot" aria-label="Modified" />}
                </button>
              </Tooltip>
            );
          })}

          <div className="toolbox-overflow-wrap">
            <Tooltip
              title="More Tools"
              description={overflowDockTools.map((t) => t.label).join(' • ')}
            >
              <button
                ref={overflowBtnRef}
                type="button"
                className={`toolbox-dock-more-btn ${isOverflowOpen ? 'open' : ''}`}
                aria-expanded={isOverflowOpen}
                aria-haspopup="menu"
                aria-label={`More manual tools (+${overflowDockTools.length})`}
                onClick={() => setIsOverflowOpen((prev) => !prev)}
              >
                <span className="toolbox-more-label">MORE</span>
                <span className="toolbox-more-count">+{overflowDockTools.length}</span>
              </button>
            </Tooltip>

            <Popover
              open={isOverflowOpen}
              onClose={() => setIsOverflowOpen(false)}
              anchorRef={overflowBtnRef}
              placement="top"
              align="end"
              mobileSheet
              sheetTitle="MANUAL TOOLS"
              guideAnchor="toolbox.overflow"
              className="toolbox-overflow-popover"
              role="menu"
              ariaLabel="Additional Manual Tools"
            >
              {overflowDockTools.map((tool) => {
                const Icon = tool.icon;
                const isActive = resolvedActiveTool === tool.id;
                return (
                  <button
                    key={tool.id}
                    type="button"
                    role="menuitem"
                    className={`toolbox-overflow-item ${isActive ? 'active' : ''}`}
                    onClick={() => handlePickTool(tool.id)}
                  >
                    <div className="toolbox-overflow-item-head">
                      <Icon size={13} />
                      <span className="toolbox-overflow-item-label">{tool.label}</span>
                      <span className="toolbox-overflow-item-meta">{tool.meta}</span>
                      {tool.dirty && <span className="toolbox-tab-dirty-dot" />}
                    </div>
                    <div className="toolbox-overflow-item-preview">
                      <Preview toolId={tool.id} />
                    </div>
                  </button>
                );
              })}
            </Popover>
          </div>
        </div>
      </div>
    </section>
  );
};
