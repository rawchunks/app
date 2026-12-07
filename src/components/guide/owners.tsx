import { createContext, useContext, useLayoutEffect, useRef } from 'react';
import { GuideRegistry } from './registry';
import type { GuideOwner, Preparation } from './types';

export const RegistryContext = createContext<GuideRegistry | null>(null);

export function useGuideOwner(owner: GuideOwner, deps?: readonly unknown[]) {
  const registry = useContext(RegistryContext);
  const latest = useRef(owner);
  latest.current = owner;
  const renderSeqRef = useRef(0);

  useLayoutEffect(() => {
    if (!registry) return;
    return registry.register({
      ...owner,
      handles: (step) => latest.current.handles(step),
      prepare: (entry) => latest.current.prepare(entry),
    });
  }, [registry, owner.id, owner.scope]);

  const ownerKey = `${owner.id}:${owner.scope}`;
  const isActive = Boolean(registry?.isOwnerActive(ownerKey));
  if (isActive && !deps) {
    renderSeqRef.current += 1;
  }

  const effectDeps: readonly unknown[] = deps
    ? [registry, owner.id, owner.scope, isActive, ...deps]
    : [registry, owner.id, owner.scope, isActive, renderSeqRef.current];

  useLayoutEffect(() => {
    if (!registry || !isActive) return;
    registry.notify();
  }, effectDeps);
}

const CARD_GUIDE_STEPS = new Set(['K5', 'K7', 'M4']);

export function useCardGuide(
  songId: string,
  versionsCount: number,
  scopePrefix: 'market' | 'profile:inspector',
) {
  useGuideOwner(
    {
      id: 'card',
      scope: `${scopePrefix}:${songId}`,
      handles: (step) => CARD_GUIDE_STEPS.has(step.id),
      prepare: ({ step, bind }) => {
        const id = bind('song', songId);
        if (id !== songId) return;
        if (step.id === 'K5' && versionsCount < 2) {
          return {
            target: 'card.version-status',
            entity: songId,
            description: 'This track has one version.',
          };
        }
        return {
          entity: songId,
          focus: step.id === 'K5' ? '[aria-pressed="true"]' : undefined,
        };
      },
    },
    [songId, versionsCount],
  );
}

export function prepareViews<T extends Record<string, unknown>>(
  current: T,
  latest: () => T,
  setters: { [K in keyof T]: (value: T[K]) => void },
  patch: Partial<T>,
  restore: T = current,
): Preparation {
  const keys = Object.keys(patch) as (keyof T)[];
  for (const key of keys) {
    if (current[key] !== patch[key]) setters[key](patch[key] as T[typeof key]);
  }
  return {
    leave: () => {
      const now = latest();
      for (const key of keys) {
        if (now[key] === patch[key] && now[key] !== restore[key]) {
          setters[key](restore[key]);
        }
      }
    },
  };
}

export function draftCanLeave(owner: string) {
  return !document.querySelector(`[data-guide-owner="${owner}"][data-guide-dirty="true"]`);
}
