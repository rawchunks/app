import { useMemo } from 'react';
import { Tooltip } from '@/components/ui/tooltip';

export interface BadgesProps {
  genres: string[];
  isMobile?: boolean;
  align?: 'left' | 'right';
}

/**
 * Compact primary genre badge + `+N` overflow tooltip.
 * Zero AG Grid / AG Charts imports so Profile, Song, and Draft views never pull chart bundles.
 */
export function Badges({
  genres,
  isMobile = false,
  align = 'left',
}: BadgesProps) {
  const cleanGenres = useMemo(() => {
    const raw = (Array.isArray(genres) ? genres : [])
      .flatMap((g) => (typeof g === 'string' ? g.split(',') : []))
      .map((g) => g.trim())
      .filter(Boolean);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const g of raw) {
      const k = g.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        out.push(g);
      }
    }
    return out;
  }, [genres]);

  if (cleanGenres.length === 0) return null;

  const firstGenre = cleanGenres[0];
  const extraGenres = cleanGenres.slice(1);
  const fullLabel = cleanGenres.join(' • ');

  return (
    <Tooltip
      title={cleanGenres.length > 1 ? `Genres (${cleanGenres.length})` : 'Genre'}
      description={fullLabel}
      position="top"
      style={{ display: 'inline-flex', minWidth: 0, maxWidth: '100%' }}
    >
      <span
        className={`earn-genre-badges${isMobile ? ' is-mobile' : ''}`}
        data-align={align}
      >
        <span className="earn-usage-modality earn-genre-badge-primary">
          {firstGenre}
        </span>
        {extraGenres.length > 0 && (
          <span className="earn-usage-modality earn-genre-badge-overflow force-show">
            +{extraGenres.length}
          </span>
        )}
      </span>
    </Tooltip>
  );
}

export interface TagsProps {
  tags: string[];
  max?: number;
  onRemove?: (tag: string) => void;
  onAdd?: () => void;
  addLabel?: string;
  addAriaLabel?: string;
  className?: string;
}

export function Tags({
  tags,
  max,
  onRemove,
  onAdd,
  addLabel = '+ ADD',
  addAriaLabel = 'Open genres modal',
  className,
}: TagsProps) {
  const canAdd = Boolean(onAdd && (max === undefined || tags.length < max));
  return (
    <div className={className || 'studio-tags-selected-badges'}>
      {tags.map((tagId) => (
        <Tooltip key={tagId} title="Click to remove">
          <button
            type="button"
            className="studio-tags-active-pill"
            onClick={() => onRemove?.(tagId)}
          >
            <span>{tagId.toUpperCase()}</span>
            {onRemove && <span className="studio-tags-active-pill-x">✕</span>}
          </button>
        </Tooltip>
      ))}
      {canAdd && (
        <button
          type="button"
          className="studio-tags-add-pill"
          onClick={onAdd}
          aria-label={addAriaLabel}
        >
          <span>{addLabel}</span>
        </button>
      )}
    </div>
  );
}
