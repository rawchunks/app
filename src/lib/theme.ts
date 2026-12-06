import { darkTheme } from 'thirdweb/react';

export interface Palette {
  background: string;
  surface: string;
  surfaceElevated: string;
  border: string;
  borderBright: string;
  primary: string;
  secondary: string;
  accent: string;
  warning: string;
  error: string;
  text: string;
  textSecondary: string;
  textTertiary: string;
}

const DEFAULTS: Palette = {
  background: '#000000',
  surface: '#0a0a0a',
  surfaceElevated: '#0f0f0f',
  border: '#262626',
  borderBright: '#474747',
  primary: '#00ff41',
  secondary: '#ff00a0',
  accent: '#00ccff',
  warning: '#ffaa00',
  error: '#ff2a6d',
  text: '#ffffff',
  textSecondary: '#b0b0b0',
  textTertiary: '#8c8c8c',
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
    surfaceElevated: cssVar('--surface-elevated', DEFAULTS.surfaceElevated),
    border: cssVar('--border', DEFAULTS.border),
    borderBright: cssVar('--border-bright', DEFAULTS.borderBright),
    primary: cssVar('--primary', DEFAULTS.primary),
    secondary: cssVar('--secondary', DEFAULTS.secondary),
    accent: cssVar('--accent', DEFAULTS.accent),
    warning: cssVar('--warning', DEFAULTS.warning),
    error: cssVar('--error', DEFAULTS.error),
    text: cssVar('--text', DEFAULTS.text),
    textSecondary: cssVar('--text-secondary', DEFAULTS.textSecondary),
    textTertiary: cssVar('--text-tertiary', DEFAULTS.textTertiary),
  };
}

export const thirdwebTheme = darkTheme({
  colors: {
    primaryButtonBg: '#00ff41',
    primaryButtonText: '#050505',
    accentButtonBg: '#00ff41',
    accentButtonText: '#050505',
    accentText: '#00ff41',
    borderColor: 'rgba(0, 255, 65, 0.25)',
    separatorLine: 'rgba(255, 255, 255, 0.08)',
    modalBg: '#09090e',
    modalOverlayBg: 'rgba(0, 0, 0, 0.88)',
    inputAutofillBg: '#101016',
    secondaryButtonBg: '#101016',
    secondaryButtonHoverBg: '#181824',
    secondaryButtonText: '#ffffff',
    connectedButtonBg: '#09090e',
    connectedButtonBgHover: '#101016',
    secondaryText: '#888899',
    primaryText: '#ffffff',
    danger: '#ff0055',
    success: '#00ff41',
    selectedTextBg: 'rgba(0, 255, 65, 0.15)',
    selectedTextColor: '#00ff41',
    skeletonBg: '#15151B',
    tertiaryBg: '#09090e',
    tooltipBg: '#101016',
    tooltipText: '#ffffff',
    scrollbarBg: '#101016',
    secondaryIconColor: '#888899',
    secondaryIconHoverBg: '#181824',
    secondaryIconHoverColor: '#00ff41',
  },
  fontFamily: "var(--font-family, 'Courier New', Courier, monospace)",
});
