import React from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface PagerProps {
  page: number;
  totalPages: number;
  onPageChange: (nextPage: number) => void;
  label?: string;
  hideWhenSingle?: boolean;
  className?: string;
}

export const Pager: React.FC<PagerProps> = ({
  page,
  totalPages,
  onPageChange,
  label = 'items',
  hideWhenSingle = true,
  className,
}) => {
  const safeTotal = Math.max(1, totalPages);
  if (hideWhenSingle && safeTotal <= 1) return null;

  const clamped = Math.max(0, Math.min(page, safeTotal - 1));

  return (
    <div className={cn('market-page-stepper', className)}>
      <button
        type="button"
        className="market-stepper-btn"
        disabled={clamped <= 0}
        onClick={() => onPageChange(Math.max(0, clamped - 1))}
        aria-label={`Previous ${label} page`}
      >
        <ChevronLeft size={12} />
      </button>
      <span className="market-stepper-label">
        {clamped + 1}/{safeTotal}
      </span>
      <button
        type="button"
        className="market-stepper-btn"
        disabled={clamped >= safeTotal - 1}
        onClick={() => onPageChange(Math.min(safeTotal - 1, clamped + 1))}
        aria-label={`Next ${label} page`}
      >
        <ChevronRight size={12} />
      </button>
    </div>
  );
};
