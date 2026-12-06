let installed = false;

/**
 * Intercepts Thirdweb's legacy sharded-wallet iframe append so browser extensions
 * with `all_frames: true` do not re-inject and emit duplicate listener warnings.
 */
export function detachLegacyIframes(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  const detached = new Map<string, HTMLElement>();
  const origAppendChild = Node.prototype.appendChild;
  Node.prototype.appendChild = function <T extends Node>(newChild: T): T {
    if (
      newChild instanceof HTMLIFrameElement &&
      typeof newChild.id === 'string' &&
      newChild.id.startsWith('thirdweb-in-app-wallet-iframe')
    ) {
      detached.set(newChild.id, newChild);
      return newChild;
    }
    return origAppendChild.call(this, newChild) as T;
  };

  const origGetElementById = Document.prototype.getElementById;
  Document.prototype.getElementById = function (elementId: string): HTMLElement | null {
    if (typeof elementId === 'string' && detached.has(elementId)) {
      return detached.get(elementId) ?? null;
    }
    return origGetElementById.call(this, elementId);
  };
}
