import React, { useRef } from 'react';
import { Tooltip } from './tooltip';
import { cn } from '@/lib/utils';

export interface TabItem<T extends string = string> {
  id: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  disabled?: boolean;
  title?: string;
  description?: string;
  shortcut?: string;
  dataGuide?: string;
}

export interface TabsProps<T extends string = string> {
  value: T;
  items: readonly TabItem<T>[];
  onChange: (next: T) => void;
  ariaLabel: string;
  className?: string;
  tabClassName?: string;
  activeClassName?: string;
  tooltipPosition?: 'top' | 'bottom' | 'left' | 'right';
}

export function Tabs<T extends string = string>({
  value,
  items,
  onChange,
  ariaLabel,
  className,
  tabClassName,
  activeClassName = 'active',
  tooltipPosition = 'bottom',
}: TabsProps<T>) {
  const listRef = useRef<HTMLDivElement | null>(null);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const enabled = items.filter((item) => !item.disabled);
    if (enabled.length <= 1) return;
    const currentIndex = enabled.findIndex((item) => item.id === value);
    let nextItem: TabItem<T> | undefined;

    if (event.key === 'ArrowRight') {
      nextItem = enabled[(currentIndex + 1 + enabled.length) % enabled.length];
    } else if (event.key === 'ArrowLeft') {
      nextItem = enabled[(currentIndex - 1 + enabled.length) % enabled.length];
    } else if (event.key === 'Home') {
      nextItem = enabled[0];
    } else if (event.key === 'End') {
      nextItem = enabled[enabled.length - 1];
    }

    if (!nextItem) return;
    event.preventDefault();
    onChange(nextItem.id);
    const target = listRef.current?.querySelector<HTMLButtonElement>(
      `[role="tab"][data-tab-id="${CSS.escape(nextItem.id)}"]`,
    );
    target?.focus();
  };

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel}
      className={cn(className)}
      onKeyDown={handleKeyDown}
    >
      {items.map((item) => {
        const selected = item.id === value;
        const button = (
          <button
            key={item.id}
            type="button"
            role="tab"
            data-tab-id={item.id}
            data-guide={item.dataGuide}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            disabled={item.disabled}
            className={cn(tabClassName, selected && activeClassName)}
            onClick={() => {
              if (!item.disabled) onChange(item.id);
            }}
          >
            {item.icon}
            <span>{item.label}</span>
            {item.badge}
          </button>
        );

        if (item.title) {
          return (
            <Tooltip
              key={item.id}
              title={item.title}
              description={item.description}
              shortcut={item.shortcut}
              position={tooltipPosition}
            >
              {button}
            </Tooltip>
          );
        }

        return button;
      })}
    </div>
  );
}
