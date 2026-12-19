import React, { forwardRef } from 'react';
import { Check, Minus } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface CheckboxProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> {
  checked?: boolean;
  indeterminate?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  ariaLabel?: string;
}

export const Checkbox = forwardRef<HTMLButtonElement, CheckboxProps>(function Checkbox(
  {
    checked = false,
    indeterminate = false,
    onCheckedChange,
    ariaLabel,
    className,
    disabled = false,
    onClick,
    'aria-label': ariaLabelProp,
    ...rest
  },
  ref,
) {
  const isMixed = Boolean(indeterminate && !checked);
  return (
    <button
      ref={ref}
      type="button"
      role="checkbox"
      aria-checked={isMixed ? 'mixed' : checked}
      aria-label={ariaLabel ?? ariaLabelProp}
      disabled={disabled}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) {
          onCheckedChange?.(!checked);
        }
      }}
      className={cn('cyber-checkbox', className)}
      {...rest}
    >
      {checked ? (
        <Check size={12} strokeWidth={3} />
      ) : isMixed ? (
        <Minus size={12} strokeWidth={3} />
      ) : null}
    </button>
  );
});
