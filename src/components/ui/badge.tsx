import React, { forwardRef } from 'react';

export interface Props extends Omit<React.HTMLAttributes<HTMLElement>, 'onClick'> {
  children: React.ReactNode;
  variant?: 'primary' | 'secondary' | 'accent' | 'warning' | 'danger' | 'muted';
  clickable?: boolean;
  active?: boolean;
  onClick?: () => void;
  className?: string;
  style?: React.CSSProperties;
}

export const Badge = forwardRef<HTMLButtonElement | HTMLSpanElement, Props>(function Badge(
  {
    children,
    variant = 'primary',
    clickable = false,
    active = false,
    onClick,
    className = '',
    style,
    ...rest
  },
  ref,
) {
  const badgeClasses = [
    'cyber-badge',
    `cyber-badge-${variant}`,
    active ? 'active' : '',
    clickable ? 'cyber-badge-clickable' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  if (clickable) {
    return (
      <button
        {...(rest as React.ButtonHTMLAttributes<HTMLButtonElement>)}
        ref={ref as React.Ref<HTMLButtonElement>}
        type="button"
        aria-pressed={active}
        onClick={onClick}
        className={badgeClasses}
        style={style}
      >
        {children}
      </button>
    );
  }

  return (
    <span
      {...(rest as React.HTMLAttributes<HTMLSpanElement>)}
      ref={ref as React.Ref<HTMLSpanElement>}
      className={badgeClasses}
      style={style}
    >
      {children}
    </span>
  );
});
