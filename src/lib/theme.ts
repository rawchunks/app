import { darkTheme } from 'thirdweb/react';

export interface Palette {
  background: string;
  surface: string;
  surfaceAlt: string;
  surfaceRaised: string;
  surfaceElevated: string;
  surfaceStudio: string;
  surfacePanel: string;
  border: string;
  borderBright: string;
  borderStudio: string;
  primary: string;
  secondary: string;
  accent: string;
  warning: string;
  error: string;
  mint: string;
  amber: string;
  orange: string;
  emerald: string;
  violet: string;
  text: string;
  textSecondary: string;
  textTertiary: string;
  inkStudio: string;
}

const DEFAULTS: Palette = {
  background: '#000000',
  surface: '#0a0a0a',
  surfaceAlt: '#111111',
  surfaceRaised: '#161616',
  surfaceElevated: '#0f0f0f',
  surfaceStudio: '#05070a',
  surfacePanel: '#090d11',
  border: '#262626',
  borderBright: '#474747',
  borderStudio: '#1b2620',
  primary: '#00ff41',
  secondary: '#ff00a0',
  accent: '#00ccff',
  warning: '#ffaa00',
  error: '#ff2a6d',
  mint: '#4ef5b8',
  amber: '#ffb700',
  orange: '#ff5500',
  emerald: '#00e676',
  violet: '#a855f7',
  text: '#ffffff',
  textSecondary: '#b0b0b0',
  textTertiary: '#8c8c8c',
  inkStudio: '#eef6f1',
};

export function cssVar(name: string, fallback = ''): string {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return fallback;
  }
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

export function readTheme(): Palette {
  return {
    background: cssVar('--bg', DEFAULTS.background),
    surface: cssVar('--surface', DEFAULTS.surface),
    surfaceAlt: cssVar('--surface-alt', DEFAULTS.surfaceAlt),
    surfaceRaised: cssVar('--surface-raised', DEFAULTS.surfaceRaised),
    surfaceElevated: cssVar('--surface-elevated', DEFAULTS.surfaceElevated),
    surfaceStudio: cssVar('--surface-studio', DEFAULTS.surfaceStudio),
    surfacePanel: cssVar('--surface-panel', DEFAULTS.surfacePanel),
    border: cssVar('--border', DEFAULTS.border),
    borderBright: cssVar('--border-bright', DEFAULTS.borderBright),
    borderStudio: cssVar('--border-studio', DEFAULTS.borderStudio),
    primary: cssVar('--primary', DEFAULTS.primary),
    secondary: cssVar('--secondary', DEFAULTS.secondary),
    accent: cssVar('--accent', DEFAULTS.accent),
    warning: cssVar('--warning', DEFAULTS.warning),
    error: cssVar('--error', DEFAULTS.error),
    mint: cssVar('--mint', DEFAULTS.mint),
    amber: cssVar('--amber', DEFAULTS.amber),
    orange: cssVar('--orange', DEFAULTS.orange),
    emerald: cssVar('--emerald', DEFAULTS.emerald),
    violet: cssVar('--violet', DEFAULTS.violet),
    text: cssVar('--text', DEFAULTS.text),
    textSecondary: cssVar('--text-secondary', DEFAULTS.textSecondary),
    textTertiary: cssVar('--text-tertiary', DEFAULTS.textTertiary),
    inkStudio: cssVar('--ink-studio', DEFAULTS.inkStudio),
  };
}

export const thirdwebTheme = darkTheme({
  colors: {
    primaryButtonBg: DEFAULTS.primary,
    primaryButtonText: DEFAULTS.surfaceStudio,
    accentButtonBg: DEFAULTS.primary,
    accentButtonText: DEFAULTS.surfaceStudio,
    accentText: DEFAULTS.primary,
    borderColor: 'rgba(0, 255, 65, 0.34)',
    separatorLine: DEFAULTS.border,
    modalBg: DEFAULTS.surface,
    modalOverlayBg: 'rgba(0, 0, 0, 0.85)',
    inputAutofillBg: DEFAULTS.surfaceAlt,
    secondaryButtonBg: DEFAULTS.surfaceAlt,
    secondaryButtonHoverBg: DEFAULTS.surfaceRaised,
    secondaryButtonText: DEFAULTS.text,
    connectedButtonBg: DEFAULTS.surface,
    connectedButtonBgHover: DEFAULTS.surfaceAlt,
    secondaryText: DEFAULTS.textSecondary,
    primaryText: DEFAULTS.text,
    danger: DEFAULTS.error,
    success: DEFAULTS.primary,
    selectedTextBg: 'rgba(0, 255, 65, 0.15)',
    selectedTextColor: DEFAULTS.primary,
    skeletonBg: DEFAULTS.surfaceRaised,
    tertiaryBg: DEFAULTS.surfaceElevated,
    tooltipBg: DEFAULTS.surface,
    tooltipText: DEFAULTS.text,
    scrollbarBg: DEFAULTS.surface,
    secondaryIconColor: DEFAULTS.textTertiary,
    secondaryIconHoverBg: DEFAULTS.surfaceRaised,
    secondaryIconHoverColor: DEFAULTS.primary,
  },
  fontFamily: "var(--font-family, 'Courier New', Courier, monospace)",
});
