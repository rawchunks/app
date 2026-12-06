import React, { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useSnapDeck } from '@/hooks/use-snap';
import { cn } from '@/lib/utils';

export interface DeckStage<T extends string = string> {
  id: T;
  label: string;
  className?: string;
  content: React.ReactNode;
}

export interface DeckProps<T extends string = string> {
  active: T;
  stages: readonly DeckStage<T>[];
  onChange: (next: T) => void;
  disabled?: boolean;
  className?: string;
  stageClassName?: string;
  ariaLabel?: string;
  dataGuide?: string;
}

const PROGRAMMATIC_SETTLE_MS = 750;
const ARRIVAL_TOLERANCE_PX = 4;

export function Deck<T extends string = string>({
  active,
  stages,
  onChange,
  disabled = false,
  className,
  stageClassName,
  ariaLabel,
  dataGuide,
}: DeckProps<T>) {
  const deckRef = useRef<HTMLDivElement | null>(null);
  const stagesRef = useRef(stages);
  const onChangeRef = useRef(onChange);
  stagesRef.current = stages;
  onChangeRef.current = onChange;

  const activeIndex = Math.max(
    0,
    stages.findIndex((stage) => stage.id === active),
  );

  const syncedIndexRef = useRef(activeIndex);
  const programmaticTargetRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(false);

  const clearProgrammatic = useCallback(() => {
    programmaticTargetRef.current = null;
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
  }, []);

  const armProgrammatic = useCallback(
    (targetIdx: number) => {
      programmaticTargetRef.current = targetIdx;
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current);
      }
      settleTimerRef.current = window.setTimeout(() => {
        programmaticTargetRef.current = null;
        settleTimerRef.current = null;
      }, PROGRAMMATIC_SETTLE_MS);
    },
    [],
  );

  useEffect(() => clearProgrammatic, [clearProgrammatic]);

  const handleStep = useCallback(
    (nextIdx: number) => {
      const nextStage = stagesRef.current[nextIdx];
      if (!nextStage) return;
      syncedIndexRef.current = nextIdx;
      armProgrammatic(nextIdx);
      onChangeRef.current(nextStage.id);
    },
    [armProgrammatic],
  );

  const { scrollToStage } = useSnapDeck({
    deckRef,
    stageCount: stages.length,
    activeIndex,
    onStep: handleStep,
    disabled: disabled || stages.length <= 1,
  });

  useLayoutEffect(() => {
    const deck = deckRef.current;
    if (!deck) return;
    if (!mountedRef.current) {
      mountedRef.current = true;
      syncedIndexRef.current = activeIndex;
      if (activeIndex > 0 && deck.clientHeight > 0) {
        deck.scrollTo({ top: activeIndex * deck.clientHeight, behavior: 'instant' });
      }
      return;
    }
    if (activeIndex === syncedIndexRef.current) return;
    syncedIndexRef.current = activeIndex;
    armProgrammatic(activeIndex);
    scrollToStage(activeIndex);
  }, [activeIndex, scrollToStage, armProgrammatic, stages.length]);

  const handleScroll = useCallback(() => {
    const deck = deckRef.current;
    if (!deck) return;
    const stageH = deck.clientHeight;
    if (stageH <= 0) return;

    const targetIdx = programmaticTargetRef.current;
    if (targetIdx !== null) {
      if (Math.abs(deck.scrollTop - targetIdx * stageH) <= ARRIVAL_TOLERANCE_PX) {
        clearProgrammatic();
      }
      return;
    }

    const list = stagesRef.current;
    if (list.length === 0) return;
    const idx = Math.max(0, Math.min(list.length - 1, Math.round(deck.scrollTop / stageH)));
    if (idx === syncedIndexRef.current) return;
    syncedIndexRef.current = idx;
    const next = list[idx];
    if (next) onChangeRef.current(next.id);
  }, [clearProgrammatic]);

  useEffect(() => {
    const deck = deckRef.current;
    if (!deck) return;
    const handleScrollEnd = () => {
      if (programmaticTargetRef.current !== null) {
        clearProgrammatic();
      }
      const stageH = deck.clientHeight;
      if (stageH <= 0) return;
      const list = stagesRef.current;
      if (list.length === 0) return;
      const idx = Math.max(0, Math.min(list.length - 1, Math.round(deck.scrollTop / stageH)));
      if (idx !== syncedIndexRef.current) {
        syncedIndexRef.current = idx;
        const next = list[idx];
        if (next) onChangeRef.current(next.id);
      }
    };
    deck.addEventListener('scrollend', handleScrollEnd);
    return () => deck.removeEventListener('scrollend', handleScrollEnd);
  }, [clearProgrammatic, stages.length]);

  if (stages.length === 0) return null;

  return (
    <div
      ref={deckRef}
      className={cn(className)}
      data-active-stage={active}
      data-guide={dataGuide}
      aria-label={ariaLabel}
      onScroll={handleScroll}
      onTouchStart={clearProgrammatic}
    >
      {stages.map((stage) => (
        <section
          key={stage.id}
          data-stage={stage.id}
          aria-label={stage.label}
          className={cn(stageClassName, stage.className)}
        >
          {stage.content}
        </section>
      ))}
    </div>
  );
}
