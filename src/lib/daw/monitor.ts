import type { ControlRoomCalBand } from './types';

export const MONITOR_CAL_BAND_COUNT = 6;

export type CalibrationProfile =
  | 'flat'
  | 'studio-monitors'
  | 'headphones-open'
  | 'headphones-closed'
  | 'car'
  | 'phone';

export interface CalPreset {
  id: string;
  label: string;
  bands: readonly ControlRoomCalBand[];
}

export const CAL_PRESETS: readonly CalPreset[] = [
  {
    id: 'flat',
    label: 'Flat',
    bands: [
      { band: 0, freq: 80, gainDb: 0, q: 0.7 },
      { band: 1, freq: 2500, gainDb: 0, q: 1.0 },
      { band: 2, freq: 10000, gainDb: 0, q: 0.8 },
    ],
  },
  {
    id: 'open-back',
    label: 'Open HP',
    bands: [
      { band: 0, freq: 55, gainDb: 2.8, q: 0.75 },
      { band: 1, freq: 3200, gainDb: -1.5, q: 1.4 },
      { band: 2, freq: 9500, gainDb: -1.8, q: 1.1 },
    ],
  },
  {
    id: 'closed-back',
    label: 'Closed HP',
    bands: [
      { band: 0, freq: 120, gainDb: -2.4, q: 1.1 },
      { band: 1, freq: 4200, gainDb: 1.4, q: 1.2 },
      { band: 2, freq: 8500, gainDb: -2.2, q: 1.4 },
    ],
  },
  {
    id: 'nearfield',
    label: 'Nearfield',
    bands: [
      { band: 0, freq: 95, gainDb: -1.6, q: 1.0 },
      { band: 1, freq: 1800, gainDb: 0.8, q: 1.1 },
      { band: 2, freq: 12000, gainDb: 0.6, q: 0.7 },
    ],
  },
  {
    id: 'car',
    label: 'Car',
    bands: [
      { band: 0, freq: 65, gainDb: 4.5, q: 0.9 },
      { band: 1, freq: 180, gainDb: 2.2, q: 1.4 },
      { band: 2, freq: 550, gainDb: -2.0, q: 1.2 },
      { band: 3, freq: 2200, gainDb: 1.8, q: 1.3 },
      { band: 4, freq: 6500, gainDb: -1.5, q: 1.1 },
      { band: 5, freq: 13000, gainDb: -4.2, q: 0.8 },
    ],
  },
  {
    id: 'phone',
    label: 'Phone',
    bands: [
      { band: 0, freq: 280, gainDb: -12, q: 0.7 },
      { band: 1, freq: 2200, gainDb: 3.5, q: 1.0 },
      { band: 2, freq: 7000, gainDb: -9, q: 0.8 },
    ],
  },
];

const PROFILE_TO_PRESET_ID: Readonly<Record<string, string>> = {
  flat: 'flat',
  'studio-monitors': 'nearfield',
  nearfield: 'nearfield',
  'headphones-open': 'open-back',
  'open-back': 'open-back',
  'headphones-closed': 'closed-back',
  'closed-back': 'closed-back',
  car: 'car',
  phone: 'phone',
};

export function mapCalibrationProfileToPreset(profile: string): CalPreset | null {
  const key = typeof profile === 'string' ? profile.trim().toLowerCase() : '';
  const presetId = PROFILE_TO_PRESET_ID[key];
  if (!presetId) return null;
  return CAL_PRESETS.find((p) => p.id === presetId) ?? null;
}

export function expandCalBandsForMonitor(
  bands: readonly ControlRoomCalBand[],
): ControlRoomCalBand[] {
  const byBand = new Map<number, ControlRoomCalBand>();
  for (const b of bands) {
    const idx = Math.max(0, Math.min(MONITOR_CAL_BAND_COUNT - 1, Math.round(b.band)));
    byBand.set(idx, { ...b, band: idx });
  }
  const full: ControlRoomCalBand[] = [];
  for (let i = 0; i < MONITOR_CAL_BAND_COUNT; i++) {
    full.push(byBand.get(i) ?? { band: i, freq: 1000, gainDb: 0, q: 1.0 });
  }
  return full;
}
