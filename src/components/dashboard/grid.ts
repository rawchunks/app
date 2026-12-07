import React from 'react';
import {
  AllCommunityModule as GridCommunityModule,
  ModuleRegistry as GridModuleRegistry,
  type ColDef,
} from 'ag-grid-community';
import {
  AllCommunityModule as ChartsCommunityModule,
  ModuleRegistry as ChartsModuleRegistry,
} from 'ag-charts-community';
import { Tooltip } from '@/components/ui/tooltip';
import { cssVar, readTheme } from '@/lib/theme';
import { escapeHtml } from './types';

GridModuleRegistry.registerModules([GridCommunityModule]);
ChartsModuleRegistry.registerModules([ChartsCommunityModule]);

export const DEFAULT_AG_COL_DEF: ColDef = {
  suppressHeaderMenuButton: true,
  sortable: false,
  resizable: false,
};

export interface AgHeaderTooltipParams {
  displayName?: string;
  tooltip?: string;
  align?: 'left' | 'right';
}

export const AgHeaderTooltip: React.FC<AgHeaderTooltipParams> = ({
  displayName = '',
  tooltip = '',
  align = 'left',
}) =>
  React.createElement(Tooltip, {
    title: displayName,
    description: tooltip,
    position: 'top',
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: align === 'right' ? 'flex-end' : 'flex-start',
      width: '100%',
    },
    children: React.createElement('span', { className: 'earn-ag-header-label' }, displayName),
  });

export interface ChartThemeTokens {
  fontFamily: string;
  primary: string;
  accent: string;
  warning: string;
  error: string;
  background: string;
  muted: string;
  gridStroke: string;
  palette: readonly [string, string, string, string, string, string];
}

export function readChartTheme(): ChartThemeTokens {
  const theme = readTheme();
  const fontFamily = cssVar('--font-family', "'Courier New', Courier, monospace");
  const muted = cssVar('--text-muted', theme.textTertiary);
  const emerald = cssVar('--stem-other', theme.primary);
  const sky = cssVar('--stem-backing-vocals', theme.accent);

  return {
    fontFamily,
    primary: theme.primary,
    accent: theme.accent,
    warning: theme.warning,
    error: theme.error,
    background: theme.background,
    muted,
    gridStroke: 'rgba(0, 255, 65, 0.08)',
    palette: [theme.primary, theme.accent, theme.error, theme.warning, emerald, sky],
  };
}

function isSafeHexColor(value?: string): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed.startsWith('#')) return false;
  const hexLen = trimmed.length - 1;
  if (hexLen !== 3 && hexLen !== 4 && hexLen !== 6 && hexLen !== 8) return false;
  for (let i = 1; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    const isUpper = code >= 65 && code <= 70;
    const isLower = code >= 97 && code <= 102;
    if (!isDigit && !isUpper && !isLower) return false;
  }
  return true;
}

export function renderTooltipHtml(
  title: string,
  rows: Array<{ label: string; value: string; color?: string; strong?: boolean }>,
): string {
  const safeTitle = escapeHtml(title);
  const rowsHtml = rows
    .map((r) => {
      const safeColor = isSafeHexColor(r.color) ? r.color!.trim() : '';
      const dot = safeColor
        ? `<span class="earn-chart-tooltip__dot" style="background:${safeColor}"></span>`
        : '';
      return `<div class="earn-chart-tooltip__row" ${r.strong ? 'data-strong="true"' : ''}>
        <span class="earn-chart-tooltip__label">${dot}${escapeHtml(r.label)}</span>
        <span class="earn-chart-tooltip__value">${escapeHtml(r.value)}</span>
      </div>`;
    })
    .join('');
  return `<div class="earn-chart-tooltip">
    <div class="earn-chart-tooltip__time">${safeTitle}</div>
    ${rowsHtml}
  </div>`;
}
