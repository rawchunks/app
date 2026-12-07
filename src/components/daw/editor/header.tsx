import React, { useRef, useState } from 'react';
import { ArrowLeft, Keyboard } from 'lucide-react';
import { useGuideOwner, prepareViews } from '@/components/guide/owners';
import { Glitch } from '@/components/ui/glitch';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { Transport } from '@/components/ui/transport';
import { Tempo } from '@/components/ui/tempo';
import { AccountChip } from '@/components/auth/chip';
import { Session } from '@/components/session/trigger';
import { useDawStore } from '@/lib/daw/store';
import { dawEngine } from '@/lib/daw/engine';

interface TransportDeckProps {
  fallbackDuration?: number;
  onTogglePlay: () => void;
  onStop: () => void;
  onReturnToZero: () => void;
  onToggleLoop: () => void;
}

const EditorTransport: React.FC<TransportDeckProps> = ({
  fallbackDuration = 0,
  onTogglePlay,
  onStop,
  onReturnToZero,
  onToggleLoop,
}) => {
  const playhead = useDawStore((s) => s.playhead);
  const duration = useDawStore((s) => s.duration);
  const tracks = useDawStore((s) => s.tracks);
  const isPlaying = useDawStore((s) => s.isPlaying);
  const loop = useDawStore((s) => s.loop);
  const selection = useDawStore((s) => s.selection);

  const baseTotal = duration > 0 ? duration : fallbackDuration;
  const total = Math.max(
    baseTotal,
    ...tracks.flatMap((t) => t.clips.map((c) => c.startTime + c.duration)),
  );

  return (
    <Transport
      isPlaying={isPlaying}
      loop={loop}
      currentTime={playhead}
      duration={total}
      hasSelection={Boolean(selection)}
      playGuideAnchor="editor.playback"
      onTogglePlay={onTogglePlay}
      onStop={onStop}
      onReturnToZero={onReturnToZero}
      onToggleLoop={onToggleLoop}
    />
  );
};

export interface Props {
  title: string;
  fallbackDuration?: number;
  trackCount: number;
  takeCount: number;
  bpm: number;
  bpmMin?: number;
  bpmMax?: number;
  activeOpCount: number;
  progress?: number;
  onBack: () => void;
  onBpmChange: (nextBpm: number) => void;
  onTogglePlay: () => void;
  onStop: () => void;
  onReturnToZero: () => void;
  onToggleLoop: () => void;
  onOpenShortcuts: () => void;
}

export const Header: React.FC<Props> = ({
  title,
  fallbackDuration,
  trackCount,
  takeCount,
  bpm,
  bpmMin,
  bpmMax,
  activeOpCount,
  progress,
  onBack,
  onBpmChange,
  onTogglePlay,
  onStop,
  onReturnToZero,
  onToggleLoop,
  onOpenShortcuts,
}) => {
  const [isTempoOpen, setIsTempoOpen] = useState(false);
  const openRef = useRef(isTempoOpen);
  openRef.current = isTempoOpen;

  useGuideOwner({
    id: 'editor',
    scope: 'tempo',
    handles: (step) => step.id === 'R1',
    prepare: () => ({
      ...prepareViews(
        { isOpen: isTempoOpen },
        () => ({ isOpen: openRef.current }),
        { isOpen: setIsTempoOpen },
        { isOpen: true },
      ),
      focus: 'input',
    }),
  });

  return (
    <div className="editor-header-bar">
      <div className="editor-header-left">
        <Tooltip title="Return to your Page" description="Exit workstation and return to your tracks">
          <Button
            data-guide="editor.back"
            variant="ghost"
            size="sm"
            onClick={onBack}
            className="editor-back-btn"
            aria-label="Return to Workspace"
          >
            <ArrowLeft size={14} /> <span className="editor-btn-label">WORKSPACE</span>
          </Button>
        </Tooltip>

        <div className="editor-header-text">
          <div className="editor-title-row">
            <Glitch text={title} className="editor-track-title" />
          </div>
          <div className="editor-track-sub">
            <span>{trackCount} TRACKS</span>
            <span>•</span>
            <span>{takeCount} TAKES</span>
            <span>•</span>
            <Tempo
              bpm={bpm}
              min={bpmMin}
              max={bpmMax}
              open={isTempoOpen}
              onOpenChange={setIsTempoOpen}
              onChange={(nextBpm) => {
                onBpmChange(nextBpm);
                dawEngine.setBpm(nextBpm);
              }}
            />
            {activeOpCount > 0 && (
              <>
                <span>•</span>
                <Badge variant="secondary">
                  {activeOpCount > 1
                    ? `${activeOpCount} TASKS`
                    : `PROCESSING ${progress === undefined ? '' : `${progress}%`}`}
                </Badge>
              </>
            )}
          </div>
        </div>
      </div>

      <EditorTransport
        fallbackDuration={fallbackDuration}
        onTogglePlay={onTogglePlay}
        onStop={onStop}
        onReturnToZero={onReturnToZero}
        onToggleLoop={onToggleLoop}
      />

      <div className="editor-header-actions">
        <Tooltip title="Keyboard Shortcuts" description="View all DAW shortcuts" shortcut="?">
          <button
            type="button"
            className="editor-transport-btn editor-shortcuts-btn"
            onClick={onOpenShortcuts}
            aria-label="Keyboard shortcuts"
          >
            <Keyboard size={13} />
          </button>
        </Tooltip>
        <Session />
        <AccountChip />
      </div>
    </div>
  );
};
