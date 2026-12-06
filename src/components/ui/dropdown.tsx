import React, { useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { Tooltip } from './tooltip';
import { Popover } from './popover';

export interface DropdownOption<T extends string = string> {
  value: T;
  label: string;
  count?: number;
  icon?: React.ComponentType<{ className?: string; size?: number }>;
  logoUrl?: string | null;
  tooltip?: string;
}

export interface BlockDropdownProps<T extends string> {
  value: T;
  options: DropdownOption<T>[];
  onChange: (next: T) => void;
  ariaLabel: string;
  align?: 'start' | 'end';
  chevron?: boolean;
  triggerIcon?: React.ComponentType<{ className?: string; size?: number }>;
  variant?: 'block' | 'header';
}

export function BlockDropdown<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  align = 'start',
  chevron = true,
  triggerIcon: TriggerIconOverride,
  variant = 'block',
}: BlockDropdownProps<T>) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const active = options.find((o) => o.value === value) ?? options[0];
  const ActiveIcon = TriggerIconOverride ?? active?.icon;

  return (
    <div
      className="earn-dropdown-wrap"
      data-open={open ? 'true' : 'false'}
      onClick={(e) => e.stopPropagation()}
    >
      <Tooltip title={active?.label || ariaLabel} description={active?.tooltip || ariaLabel}>
        <button
          ref={triggerRef}
          type="button"
          className={variant === 'header' ? 'earn-control-switcher' : 'earn-sort-dropdown__trigger'}
          data-open={open ? 'true' : 'false'}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={ariaLabel}
          onClick={() => setOpen((prev) => !prev)}
        >
          {active?.logoUrl ? (
            <img src={active.logoUrl} alt="" className="earn-network-filter__logo" />
          ) : ActiveIcon ? (
            <ActiveIcon
              className={
                variant === 'header' ? 'earn-control-switcher__icon' : 'earn-sort-dropdown__icon'
              }
            />
          ) : null}
          <span
            className={
              variant === 'header' ? 'earn-control-switcher__label' : 'earn-sort-dropdown__label'
            }
          >
            {active?.label}
          </span>
          {chevron && (
            <ChevronDown
              className={
                variant === 'header'
                  ? 'earn-control-switcher__chevron'
                  : 'earn-sort-dropdown__icon earn-sort-dropdown__chevron'
              }
            />
          )}
        </button>
      </Tooltip>

      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        placement="bottom"
        align={align}
        mobileSheet
        sheetTitle={ariaLabel.toUpperCase()}
        className="earn-dropdown-menu"
        role="listbox"
        ariaLabel={ariaLabel}
      >
        {options.map((opt) => {
          const Icon = opt.icon;
          const isSelected = opt.value === value;
          return (
            <button
              key={opt.value}
              type="button"
              role="option"
              aria-selected={isSelected}
              className="earn-dropdown-item"
              data-active={isSelected ? 'true' : 'false'}
              title={opt.tooltip}
              onClick={() => {
                onChange(opt.value);
                setOpen(false);
              }}
            >
              {opt.logoUrl ? (
                <img src={opt.logoUrl} alt="" className="earn-network-filter__logo" />
              ) : Icon ? (
                <Icon className="earn-sort-dropdown__icon" />
              ) : null}
              <span>{opt.label}</span>
              {opt.count !== undefined && (
                <span className="earn-sort-dropdown__count">{opt.count}</span>
              )}
              {isSelected && <Check className="earn-dropdown-item__check" />}
            </button>
          );
        })}
      </Popover>
    </div>
  );
}

export const Dropdown = BlockDropdown;
