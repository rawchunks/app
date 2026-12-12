/**
 * Attaches a non-passive native wheel listener so handlers can call `preventDefault()`
 * without triggering browser passive-listener console errors.
 */
export function bindWheel(
  el: HTMLElement | null,
  handler: (event: WheelEvent) => void,
): () => void {
  if (!el) return () => {};
  el.addEventListener('wheel', handler, { passive: false });
  return () => {
    el.removeEventListener('wheel', handler);
  };
}
