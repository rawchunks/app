import React from 'react';
import { Clapperboard, Image as ImageIcon, Layers, RefreshCw } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import type { Song } from '@/lib/schema';
import type { Quality, Score, Section, Shot } from '@/lib/video/types';
import { QUALITIES, shotNumber, type ImageScale } from './meta';

export interface StageProps {
  song: Song;
  score?: Score | null;
  stageShot: Shot | null;
  playing: boolean;
  hasPlan?: boolean;
  isPlanning?: boolean;
  showIdleCta?: boolean;
  className: string;
  ariaLabel: string;
  slotARef: React.RefObject<HTMLVideoElement | null>;
  slotBRef: React.RefObject<HTMLVideoElement | null>;
  onTogglePlay: () => void;
}

export const Stage: React.FC<StageProps> = ({
  song,
  score,
  stageShot,
  hasPlan = false,
  isPlanning = false,
  showIdleCta = false,
  className,
  ariaLabel,
  slotARef,
  slotBRef,
  onTogglePlay,
}) => (
  <div
    className={className}
    onClick={onTogglePlay}
    role="button"
    tabIndex={0}
    aria-label={ariaLabel}
    onKeyDown={(e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onTogglePlay();
      }
    }}
  >
    {stageShot?.startFrame?.url ? (
      <img
        src={stageShot.startFrame.url}
        alt={stageShot.prompt || song.title}
        className="video-player-backdrop"
      />
    ) : showIdleCta ? (
      <div className="video-stage-empty">
        <img
          src={song.image || '/branding/mark.svg'}
          alt={song.title}
          className="video-stage-cover"
        />
        {!hasPlan && !isPlanning && (
          <div className="video-stage-cta">
            <span className="video-stage-cta-title">{song.title}</span>
            <span className="video-stage-cta-sub">
              {score ? `${score.bpm} BPM · ${score.sections?.length ?? 0} sections ready` : 'Analyzing track…'}
            </span>
          </div>
        )}
      </div>
    ) : (
      <img src={song.image || '/branding/mark.svg'} alt={song.title} className="video-stage-cover" />
    )}

    <video
      ref={slotARef}
      playsInline
      muted
      preload="auto"
      data-active="false"
      className="video-player-slot"
    />
    <video
      ref={slotBRef}
      playsInline
      muted
      preload="auto"
      data-active="false"
      className="video-player-slot"
    />
  </div>
);

export interface TakesProps {
  shot: Shot;
  showSingleBadge?: boolean;
  compact?: boolean;
  onSelectTake: (shotId: string, takeId: string) => void;
}

export const Takes: React.FC<TakesProps> = ({
  shot,
  showSingleBadge = false,
  compact = true,
  onSelectTake,
}) => {
  const takes = Array.isArray(shot.takes) ? shot.takes : [];
  if (takes.length === 0) return null;
  if (takes.length === 1) {
    if (!showSingleBadge) return null;
    return (
      <Tooltip title={`Take 1 · ${takes[0].resolution}`}>
        <span className="video-take-badge">T1</span>
      </Tooltip>
    );
  }
  return (
    <div
      className={`video-take-group ${compact ? 'is-compact' : ''}`.trim()}
      role="group"
      aria-label={`Shot ${shotNumber(shot)} takes`}
    >
      {takes.map((tk, idx) => {
        const isActive =
          (shot.activeTakeId ?? shot.clipKey) === tk.id ||
          (!shot.activeTakeId && shot.clipUrl === tk.url);
        return (
          <Tooltip
            key={tk.id}
            title={`Take ${idx + 1}`}
            description={`${tk.resolution}${isActive ? ' · Active' : ' · Switch cut'}`}
          >
            <button
              type="button"
              className={`video-seg-btn ${isActive ? 'active' : ''}`}
              aria-pressed={isActive}
              onClick={(e) => {
                e.stopPropagation();
                onSelectTake(shot.id, tk.id);
              }}
            >
              T{idx + 1}
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
};

export interface QualityControlProps {
  value: Quality;
  disabled?: boolean;
  withTooltips?: boolean;
  onChange: (quality: Quality) => void;
}

export const QualityControl: React.FC<QualityControlProps> = ({
  value,
  disabled = false,
  withTooltips = true,
  onChange,
}) => (
  <div className="video-quality-group" role="group" aria-label="Video Quality">
    {QUALITIES.map((q) => {
      const btn = (
        <button
          key={q.value}
          type="button"
          className="video-seg-btn"
          aria-pressed={value === q.value}
          disabled={disabled}
          onClick={() => onChange(q.value)}
        >
          {q.label}
        </button>
      );
      if (!withTooltips) return btn;
      return (
        <Tooltip key={q.value} title={q.label} description={q.description}>
          {btn}
        </Tooltip>
      );
    })}
  </div>
);

export interface ScaleControlProps {
  value: ImageScale;
  ariaLabel: string;
  noun: string;
  withTooltips?: boolean;
  onChange: (scale: ImageScale) => void;
}

export const ScaleControl: React.FC<ScaleControlProps> = ({
  value,
  ariaLabel,
  noun,
  withTooltips = true,
  onChange,
}) => (
  <div className="video-quality-group" role="group" aria-label={ariaLabel}>
    {(['1K', '2K'] as const).map((sz) => {
      const btn = (
        <button
          key={sz}
          type="button"
          className={`video-seg-btn ${value === sz ? 'active' : ''}`}
          aria-pressed={value === sz}
          onClick={() => onChange(sz)}
        >
          {sz}
        </button>
      );
      if (!withTooltips) return btn;
      return (
        <Tooltip
          key={sz}
          title={`${sz} ${noun}`}
          description={sz === '2K' ? 'High-detail image output' : 'Fast preview image output'}
        >
          {btn}
        </Tooltip>
      );
    })}
  </div>
);

export interface ChoiceOption<T extends string> {
  value: T;
  label: string;
  badge: string;
  detail: string;
}

export interface ChoiceProps<T extends string> {
  value: T;
  options: readonly ChoiceOption<T>[];
  ariaLabel: string;
  onChange: (value: T) => void;
}

export function Choice<T extends string>({ value, options, ariaLabel, onChange }: ChoiceProps<T>) {
  return (
    <div className="video-upscale-options" role="radiogroup" aria-label={ariaLabel}>
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            className={`video-upscale-opt ${active ? 'is-selected' : ''}`}
            onClick={() => onChange(opt.value)}
          >
            <span className="video-upscale-opt-head">
              <span className="video-upscale-opt-title">{opt.label}</span>
              <span className="video-upscale-badge">{opt.badge}</span>
            </span>
            <span className="video-upscale-opt-detail">{opt.detail}</span>
          </button>
        );
      })}
    </div>
  );
}

export interface SectionActionsProps {
  section: Section;
  unsketchedCount: number;
  isSketchingAll: boolean;
  isPlanningFresh: boolean;
  isPlanning?: boolean;
  onSketch: (sectionId: string) => void;
  onRender: (sectionId: string) => void;
  onOpenBoard?: () => void;
  onReplan?: (sectionId: string) => void;
}

export const SectionActions: React.FC<SectionActionsProps> = ({
  section,
  unsketchedCount,
  isSketchingAll,
  isPlanningFresh,
  isPlanning = false,
  onSketch,
  onRender,
  onOpenBoard,
  onReplan,
}) => (
  <>
    {unsketchedCount > 0 && (
      <Tooltip
        title={`Sketch Section (${unsketchedCount})`}
        description={`Generate opening frames for ${section.label}`}
      >
        <button
          type="button"
          className="video-mini-btn"
          disabled={isSketchingAll}
          onClick={() => onSketch(section.id)}
          aria-label={`Sketch ${unsketchedCount} shots in ${section.label}`}
        >
          <ImageIcon size={12} />
          <span className="video-btn-label">Sketch</span>
          <span className="video-btn-count">{unsketchedCount}</span>
        </button>
      </Tooltip>
    )}
    <Tooltip
      title={`Render ${section.label}`}
      description="Render all unlocked shots in this section"
    >
      <button
        type="button"
        className="video-mini-btn"
        disabled={isPlanningFresh}
        onClick={() => onRender(section.id)}
        aria-label={`Render ${section.label}`}
      >
        <Clapperboard size={12} />
        <span className="video-btn-label">Render</span>
      </button>
    </Tooltip>
    {onOpenBoard && (
      <Tooltip
        title="Storyboard View"
        description="Open section script & storyboard grid"
        className="video-filmstrip-board-wrap"
      >
        <button
          type="button"
          className="video-mini-btn"
          onClick={onOpenBoard}
          aria-label="Open storyboard view"
        >
          <Layers size={12} />
          <span className="video-btn-label">Board</span>
        </button>
      </Tooltip>
    )}
    {onReplan && (
      <Tooltip
        title={`Re-plan ${section.label}`}
        description="Re-imagine shots for this section"
      >
        <button
          type="button"
          className="video-mini-btn"
          disabled={isPlanning}
          onClick={() => onReplan(section.id)}
          aria-label={`Re-plan ${section.label}`}
        >
          <RefreshCw size={12} />
          <span className="video-btn-label">Re-plan</span>
        </button>
      </Tooltip>
    )}
  </>
);
