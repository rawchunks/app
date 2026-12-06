import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Popover } from '@/components/ui/popover';
import { cn } from '@/lib/utils';

interface SelectContextType {
  value: string;
  onValueChange: (val: string) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
}

const SelectContext = createContext<SelectContextType | null>(null);

export interface SelectProps {
  value: string;
  onValueChange: (value: string) => void;
  children: React.ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function Select({ value, onValueChange, children, open: controlledOpen, onOpenChange }: SelectProps) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = (next: boolean) => {
    setLocalOpen(next);
    onOpenChange?.(next);
  };
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  return (
    <SelectContext.Provider value={{ value, onValueChange, open, setOpen, triggerRef }}>
      <div className="select-wrapper">{children}</div>
    </SelectContext.Provider>
  );
}

export interface SelectTriggerProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {}

export function SelectTrigger({ className, children, onClick, onKeyDown, ...props }: SelectTriggerProps) {
  const ctx = useContext(SelectContext);
  if (!ctx) throw new Error('SelectTrigger must be used within Select');

  return (
    <button
      ref={ctx.triggerRef}
      type="button"
      {...props}
      aria-expanded={ctx.open}
      aria-haspopup="listbox"
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) ctx.setOpen(!ctx.open);
      }}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.defaultPrevented) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          if (!ctx.open) ctx.setOpen(true);
        }
      }}
      className={cn('select-trigger', className)}
    >
      {children}
    </button>
  );
}

export interface SelectContentProps extends React.HTMLAttributes<HTMLDivElement> {
  sheetTitle?: string;
  align?: 'start' | 'end' | 'center';
}

export function SelectContent({ className, children, sheetTitle, align = 'start', ...props }: SelectContentProps) {
  const ctx = useContext(SelectContext);
  if (!ctx) throw new Error('SelectContent must be used within Select');
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!ctx.open) return;
    const frame = requestAnimationFrame(() => {
      const selected = listRef.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
      const first = listRef.current?.querySelector<HTMLElement>('[role="option"]');
      (selected ?? first)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [ctx.open]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = [...(listRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(index + 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  return (
    <Popover
      open={ctx.open}
      onClose={() => ctx.setOpen(false)}
      anchorRef={ctx.triggerRef}
      placement="bottom"
      align={align}
      matchAnchorWidth
      mobileSheet
      sheetTitle={sheetTitle}
      role="listbox"
      className={cn('select-content select-content-portal', className)}
      onKeyDown={handleKeyDown}
    >
      <div ref={listRef} className="select-list" {...props}>
        {children}
      </div>
    </Popover>
  );
}

export interface SelectItemProps {
  value: string;
  className?: string;
  children: React.ReactNode;
}

export function SelectItem({ value, className, children }: SelectItemProps) {
  const ctx = useContext(SelectContext);
  if (!ctx) throw new Error('SelectItem must be used within Select');

  const isSelected = ctx.value === value;

  return (
    <div
      role="option"
      aria-selected={isSelected}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          ctx.onValueChange(value);
          ctx.setOpen(false);
          ctx.triggerRef.current?.focus({ preventScroll: true });
        }
      }}
      onClick={() => {
        ctx.onValueChange(value);
        ctx.setOpen(false);
      }}
      className={cn('select-item', isSelected && 'select-item-selected', className)}
    >
      {children}
    </div>
  );
}
