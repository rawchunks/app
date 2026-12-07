import { GUIDE_FLOWS } from './steps';
import type { GuideFlowId } from './types';

const known = (value: string): value is GuideFlowId => Object.hasOwn(GUIDE_FLOWS, value);

function parseGuideEntry(
  raw: string,
): { id: GuideFlowId; version: number; state: 'c' | 'd' } | null {
  const parts = raw.split(':');
  if (parts.length !== 4 || parts[0] !== 'guide') return null;
  const [, id, versionStr, state] = parts;
  if (!known(id)) return null;
  if (state !== 'c' && state !== 'd') return null;
  if (!versionStr) return null;
  for (let i = 0; i < versionStr.length; i++) {
    const code = versionStr.charCodeAt(i);
    if (code < 48 || code > 57) return null;
  }
  const version = Number(versionStr);
  if (!Number.isSafeInteger(version) || version <= 0) return null;
  return { id, version, state };
}

export function normalizeGuides(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const statuses = new Map<GuideFlowId, { version: number; state: 'c' | 'd' }>();
  const other = new Set<string>();

  for (const item of values) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const parsed = parseGuideEntry(trimmed);
    if (!parsed) {
      if (!known(trimmed)) other.add(trimmed);
      continue;
    }
    const prior = statuses.get(parsed.id);
    if (
      !prior ||
      parsed.version > prior.version ||
      (parsed.version === prior.version && parsed.state === 'c')
    ) {
      statuses.set(parsed.id, { version: parsed.version, state: parsed.state });
    }
  }

  const canonical = [...statuses]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, value]) => `guide:${id}:${value.version}:${value.state}`);
  return [...canonical, ...other];
}

export function guideSeen(values: string[], id: GuideFlowId) {
  return normalizeGuides(values).some((item) => item.startsWith(`guide:${id}:`));
}

export function setGuideStatus(
  values: string[],
  id: GuideFlowId,
  state: 'completed' | 'dismissed',
) {
  const rest = normalizeGuides(values).filter((item) => !item.startsWith(`guide:${id}:`));
  return normalizeGuides([
    `guide:${id}:${GUIDE_FLOWS[id].version}:${state === 'completed' ? 'c' : 'd'}`,
    ...rest,
  ]);
}
