import React, { useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { Tooltip } from '../daw/Tooltip';
import { Popover } from '../popover';
import type { DropdownOption } from './utils';

export interface AgHeaderTooltipParams {
  displayName?: string;
  tooltip?: string;
  align?: 'left' | 'right';
}

export const AgHeaderTooltip: React.FC<AgHeaderTooltipParams> = ({
  displayName = '',
  tooltip = '',
  align = 'left',
}) => (
  <Tooltip
    title={displayName}
    description={tooltip}
    position="top"
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: align === 'right' ? 'flex-end' : 'flex-start',
      width: '100%',
    }}
  >
    <span className="cm-ag-header-label">{displayName}</span>
  </Tooltip>
);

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
      className="cm-dropdown-wrap"
      data-open={open ? 'true' : 'false'}
      onClick={(e) => e.stopPropagation()}
    >
      <Tooltip title={active?.label || ariaLabel} description={active?.tooltip || ariaLabel}>
        <button
          ref={triggerRef}
          type="button"
          className={variant === 'header' ? 'cm-control-switcher' : 'cm-sort-dropdown__trigger'}
          data-open={open ? 'true' : 'false'}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={ariaLabel}
          onClick={() => setOpen((prev) => !prev)}
        >
          {active?.logoUrl ? (
            <img src={active.logoUrl} alt="" className="cm-network-filter__logo" />
          ) : ActiveIcon ? (
            <ActiveIcon
              className={
                variant === 'header' ? 'cm-control-switcher__icon' : 'cm-sort-dropdown__icon'
              }
            />
          ) : null}
          <span
            className={
              variant === 'header' ? 'cm-control-switcher__label' : 'cm-sort-dropdown__label'
            }
          >
            {active?.label}
          </span>
          {chevron && (
            <ChevronDown
              className={
                variant === 'header' ? 'cm-control-switcher__chevron' : 'cm-sort-dropdown__icon'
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
        className="cm-dropdown-menu"
        role="listbox"
        ariaLabel={ariaLabel}
      >
        {options.map((opt) => {
          const Icon = opt.icon;
          const isSelected = opt.value === value;
          return (
            <Tooltip
              key={opt.value}
              title={opt.label}
              description={opt.tooltip}
              position="left"
              style={{ display: 'flex', width: '100%' }}
            >
              <button
                type="button"
                role="option"
                aria-selected={isSelected}
                className="cm-dropdown-item"
                data-active={isSelected ? 'true' : 'false'}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
              >
                {opt.logoUrl ? (
                  <img src={opt.logoUrl} alt="" className="cm-network-filter__logo" />
                ) : Icon ? (
                  <Icon className="cm-sort-dropdown__icon" />
                ) : null}
                <span>{opt.label}</span>
                {opt.count !== undefined && (
                  <span className="cm-sort-dropdown__count">{opt.count}</span>
                )}
                {isSelected && <Check className="cm-dropdown-item__check" />}
              </button>
            </Tooltip>
          );
        })}
      </Popover>
    </div>
  );
}
