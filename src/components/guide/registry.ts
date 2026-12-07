import type { GuideOwner, GuideOwnerId, GuideStep, Preparation } from './types';

const CLIP_OVERFLOW = new Set(['auto', 'scroll', 'hidden', 'clip']);

const OWNER_ORDER: GuideOwnerId[] = [
  'navigation',
  'account',
  'funding',
  'funding-panel',
  'network',
  'studio',
  'workspace',
  'dashboard',
  'market',
  'editor',
  'board',
  'toolbox',
  'ai',
  'keys',
  'drums',
  'code',
  'sample',
  'fx',
  'mixer',
  'card',
  'license',
  'profile',
  'waveform',
];

const BOUNDARY_OWNERS = new Set<GuideOwnerId>(['studio', 'workspace', 'dashboard', 'market']);

export class GuideRegistry {
  owners = new Map<string, GuideOwner>();
  onBoundaryChange?: () => void;
  private listeners = new Set<() => void>();
  private activeSteps = new Map<symbol, GuideStep>();

  register(owner: GuideOwner) {
    const key = `${owner.id}:${owner.scope}`;
    this.owners.set(key, owner);
    this.notify();
    return () => {
      if (this.owners.get(key) === owner) {
        this.owners.delete(key);
        if (BOUNDARY_OWNERS.has(owner.id) || (owner.id === 'editor' && owner.scope !== 'tempo')) {
          this.onBoundaryChange?.();
        }
      }
      this.notify();
    };
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  isOwnerActive(key: string): boolean {
    if (this.activeSteps.size === 0) return false;
    const owner = this.owners.get(key);
    if (!owner) return false;
    for (const step of this.activeSteps.values()) {
      if (owner.handles(step)) return true;
    }
    return false;
  }

  notify() {
    this.listeners.forEach((listener) => listener());
  }

  enter(step: GuideStep, bindings: Map<string, string>, changed: (result: Preparation) => void) {
    const token = Symbol('guide-step');
    this.activeSteps.set(token, step);
    const controller = new AbortController();
    const prepared = new Map<string, Preparation>();
    const cleanups: Preparation[] = [];
    let updating = false;

    const update = () => {
      if (controller.signal.aborted || updating) return;
      updating = true;
      for (const [key, owner] of [...this.owners].sort(
        ([, a], [, b]) => OWNER_ORDER.indexOf(a.id) - OWNER_ORDER.indexOf(b.id),
      )) {
        if ((prepared.has(key) && !prepared.get(key)?.retry?.()) || !owner.handles(step)) continue;
        // Reserve before preparation: a state change can synchronously register a child owner.
        prepared.set(key, {});
        const result =
          owner.prepare({
            step,
            signal: controller.signal,
            bind: (name, candidate) => {
              if (!bindings.has(name) && candidate) bindings.set(name, candidate);
              return bindings.get(name);
            },
          }) ?? {};
        prepared.set(key, result);
        cleanups.push(result);
      }
      updating = false;
      changed(Object.assign({}, ...prepared.values()));
    };

    const unsubscribe = this.subscribe(update);
    update();
    let left = false;

    return {
      signal: controller.signal,
      canLeave: (next?: GuideStep) =>
        [...prepared.values()].every((result) => !result.canLeave || result.canLeave(next)),
      leave: (next?: GuideStep) => {
        if (left) return;
        left = true;
        this.activeSteps.delete(token);
        controller.abort();
        unsubscribe();
        cleanups.reverse().forEach((result) => result.leave?.(next));
      },
    };
  }
}

export function anchor(name: string, entity?: string): HTMLElement | null {
  const nodes = document.querySelectorAll<HTMLElement>(`[data-guide="${name.replaceAll('"', '\\"')}"]`);
  const visible = [...nodes]
    .filter((node) => !entity || node.closest('[data-guide-entity]')?.getAttribute('data-guide-entity') === entity)
    .filter((node) => {
      if (!node.isConnected || node.closest('[inert], [aria-hidden="true"]')) return false;
      for (let parent: HTMLElement | null = node; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          (style.opacity !== '' && Number(style.opacity) === 0)
        ) {
          return false;
        }
      }
      return node.getBoundingClientRect().width > 2;
    });
  return visible.find((node) => node.closest('.modal-overlay')) ?? visible[0] ?? null;
}

export function visibleRect(node: HTMLElement): DOMRect | null {
  if (!node.isConnected || node.closest('[inert], [aria-hidden="true"]')) return null;
  let rect = node.getBoundingClientRect();
  let left = rect.left;
  let top = rect.top;
  let right = rect.right;
  let bottom = rect.bottom;

  for (let parent: HTMLElement | null = node; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      (style.opacity !== '' && Number(style.opacity) === 0)
    ) {
      return null;
    }
    if (parent !== node) {
      rect = parent.getBoundingClientRect();
      if (CLIP_OVERFLOW.has(style.overflowX)) {
        left = Math.max(left, rect.left);
        right = Math.min(right, rect.right);
      }
      if (CLIP_OVERFLOW.has(style.overflowY)) {
        top = Math.max(top, rect.top);
        bottom = Math.min(bottom, rect.bottom);
      }
    }
  }

  const viewport = window.visualViewport;
  left = Math.max(viewport?.offsetLeft ?? 0, left);
  top = Math.max(viewport?.offsetTop ?? 0, top);
  right = Math.min((viewport?.offsetLeft ?? 0) + (viewport?.width ?? window.innerWidth), right);
  bottom = Math.min((viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight), bottom);
  return right - left > 2 && bottom - top > 2 ? new DOMRect(left, top, right - left, bottom - top) : null;
}

export function focusAnchor(node: HTMLElement, selector?: string) {
  const root = node.matches('[role="dialog"]') ? node.querySelector<HTMLElement>('.modal-body-wrap') ?? node : node;
  let focus =
    (selector === 'self' ? node : selector ? node.querySelector<HTMLElement>(selector) : null) ??
    (node.matches('button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]')
      ? node
      : root.querySelector<HTMLElement>('[aria-selected="true"], [aria-pressed="true"]') ??
        root.querySelector<HTMLElement>(
          'textarea:not(:disabled), input:not(:disabled):not([type="file"]), select:not(:disabled), button:not(:disabled), [tabindex="0"]',
        )) ??
    node;

  if (focus.matches(':disabled')) {
    focus = focus.parentElement ?? node;
    if (!focus.hasAttribute('aria-label')) {
      focus.setAttribute('aria-label', node.getAttribute('aria-label') ?? node.textContent?.trim() ?? 'Control status');
    }
  }
  if (!focus.hasAttribute('tabindex') && !focus.matches('button, a, input, textarea, select')) {
    focus.tabIndex = -1;
  }
  focus.focus({ preventScroll: true });
  return focus;
}
