/**
 * Canonical Master Bus Chain Helpers (`chain.ts`)
 * Single source of truth for reading, seeding, ordering, and bypassing EQ + Limiter
 * devices on `master.devices`.
 */

import {
  createDefaultDevice,
  type DAWTrack,
  type Device,
} from '@/lib/daw/types';

export interface MasterChainResult {
  eq: Device;
  limiter: Device;
  devices: Device[];
  changed: boolean;
}

function resolveMasterDevices(input: readonly DAWTrack[] | DAWTrack | readonly Device[] | undefined): readonly Device[] {
  if (!input) return [];
  if (Array.isArray(input)) {
    if (input.length === 0) return [];
    const first = input[0] as DAWTrack | Device;
    if ('clips' in first || 'volume' in first) {
      const tracks = input as readonly DAWTrack[];
      const master = tracks.find((t) => t.id === 'master');
      return master?.devices ?? [];
    }
    return input as readonly Device[];
  }
  return (input as DAWTrack).devices ?? [];
}

/**
 * Returns the canonical Master EQ device from `master.devices` (or `undefined` if absent).
 */
export function getMasterEqDevice(
  input: readonly DAWTrack[] | DAWTrack | readonly Device[] | undefined,
): Device | undefined {
  const devices = resolveMasterDevices(input);
  return devices.find((d) => d.kind === 'eq');
}

/**
 * Returns the terminal Master Limiter device from `master.devices` (last limiter in chain).
 */
export function getMasterLimiterDevice(
  input: readonly DAWTrack[] | DAWTrack | readonly Device[] | undefined,
): Device | undefined {
  const devices = resolveMasterDevices(input);
  for (let i = devices.length - 1; i >= 0; i--) {
    if (devices[i].kind === 'limiter') return devices[i];
  }
  return undefined;
}

/**
 * Ensures `master.devices` contains both a canonical EQ (placed at the front when seeded)
 * and a terminal Limiter (placed at the end when seeded), without duplicating existing slots.
 */
export function ensureMasterChainDevices(
  input: readonly DAWTrack[] | DAWTrack | readonly Device[] | undefined,
): MasterChainResult {
  const current = [...resolveMasterDevices(input)];
  let changed = false;

  let eq = current.find((d) => d.kind === 'eq');
  if (!eq) {
    eq = createDefaultDevice('eq');
    eq.name = 'Master EQ';
    current.unshift(eq);
    changed = true;
  }

  let limiter: Device | undefined;
  for (let i = current.length - 1; i >= 0; i--) {
    if (current[i].kind === 'limiter') {
      limiter = current[i];
      break;
    }
  }
  if (!limiter) {
    limiter = createDefaultDevice('limiter');
    limiter.name = 'Master Limiter';
    current.push(limiter);
    changed = true;
  }

  return { eq, limiter, devices: current, changed };
}

/**
 * Inserts a processor strictly ahead of the terminal Master Limiter so true-peak limiting
 * always protects the final output stage.
 */
export function insertBeforeMasterLimiter(
  devices: readonly Device[],
  device: Device,
): Device[] {
  const next = [...devices];
  let limiterIdx = -1;
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i].kind === 'limiter') {
      limiterIdx = i;
      break;
    }
  }
  if (limiterIdx === -1) {
    next.push(device);
  } else {
    next.splice(limiterIdx, 0, device);
  }
  return next;
}

/**
 * Applies a uniform bypass state across all Master chain devices cleanly.
 */
export function syncMasterChainBypass(
  devices: readonly Device[],
  bypassed: boolean,
): Device[] {
  return devices.map((dev) => ({
    ...dev,
    bypassed,
    enabled: !bypassed,
  }));
}
