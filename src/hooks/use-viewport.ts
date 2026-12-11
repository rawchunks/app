import { useEffect, useRef, useState, type RefObject } from 'react';

export interface Dimensions {
  width: number;
  height: number;
}

function readMatch(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(query).matches;
}

export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => readMatch(query));
  const matchesRef = useRef(matches);
  matchesRef.current = matches;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(query);
    const update = () => {
      if (mq.matches !== matchesRef.current) {
        setMatches(mq.matches);
      }
    };
    update();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', update);
      return () => mq.removeEventListener('change', update);
    }
    mq.addListener?.(update);
    return () => mq.removeListener?.(update);
  }, [query]);

  return matches;
}

export function useMobile(breakpoint = 768): boolean {
  return useMedia(`(max-width: ${breakpoint}px)`);
}

export function useCoarse(): boolean {
  return useMedia('(hover: none), (pointer: coarse)');
}

function readViewport(): Dimensions {
  if (typeof window === 'undefined') return { width: 1440, height: 900 };
  return {
    width: Math.round(window.visualViewport?.width ?? window.innerWidth),
    height: Math.round(window.visualViewport?.height ?? window.innerHeight),
  };
}

export function useViewport(): Dimensions {
  const [size, setSize] = useState<Dimensions>(readViewport);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let raf = 0;
    const sync = () => {
      raf = 0;
      const next = readViewport();
      setSize((prev) => (prev.width === next.width && prev.height === next.height ? prev : next));
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(sync);
    };
    sync();
    window.addEventListener('resize', schedule);
    window.visualViewport?.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', schedule);
      window.visualViewport?.removeEventListener('resize', schedule);
    };
  }, []);

  return size;
}

export function useSize<T extends HTMLElement>(ref: RefObject<T | null>): Dimensions {
  const [size, setSize] = useState<Dimensions>({ width: 0, height: 0 });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const node = ref.current;
      if (!node) return;
      const nextWidth = Math.round(node.clientWidth);
      const nextHeight = Math.round(node.clientHeight);
      setSize((prev) =>
        prev.width === nextWidth && prev.height === nextHeight
          ? prev
          : { width: nextWidth, height: nextHeight },
      );
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return () => cancelAnimationFrame(raf);
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [ref]);

  return size;
}
