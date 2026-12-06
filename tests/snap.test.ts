import { describe, expect, it } from 'vitest';
import {
  createSnapWheelController,
  normalizeWheelDeltaY,
} from '../src/hooks/use-snap';

describe('use-snap wheel gesture state machine', () => {
  it('normalizes pixel, line, and page wheel delta modes', () => {
    expect(normalizeWheelDeltaY(40, 0)).toBe(40);
    expect(normalizeWheelDeltaY(3, 1)).toBe(96);
    expect(normalizeWheelDeltaY(-1, 2)).toBe(-240);
  });

  it('ignores accidental trackpad micro-brushes below 72px threshold', () => {
    const ctrl = createSnapWheelController();
    let idx = 0;

    // Small scattered brushes with pauses should never trigger a jump
    expect(ctrl.onWheel({ deltaY: 18, now: 100, currentIndex: idx, stageCount: 3 })).toEqual({
      step: 0,
      nextIndex: 0,
    });
    expect(ctrl.onWheel({ deltaY: 22, now: 140, currentIndex: idx, stageCount: 3 })).toEqual({
      step: 0,
      nextIndex: 0,
    });
    // Pause > 180ms resets accumulator
    expect(ctrl.onWheel({ deltaY: 45, now: 400, currentIndex: idx, stageCount: 3 })).toEqual({
      step: 0,
      nextIndex: 0,
    });
    // Direction reversal also resets accumulator
    expect(ctrl.onWheel({ deltaY: -35, now: 430, currentIndex: idx, stageCount: 3 })).toEqual({
      step: 0,
      nextIndex: 0,
    });
  });

  it('steps exactly ONE stage on a single deliberate flick and absorbs the entire macOS inertia tail without skipping Stage 02', () => {
    const ctrl = createSnapWheelController();
    let idx = 0;

    // Initial flick crosses 72px threshold -> steps 0 -> 1
    const first = ctrl.onWheel({ deltaY: 30, now: 1000, currentIndex: idx, stageCount: 3 });
    expect(first).toEqual({ step: 0, nextIndex: 0 });

    const trigger = ctrl.onWheel({ deltaY: 55, now: 1016, currentIndex: idx, stageCount: 3 });
    expect(trigger).toEqual({ step: 1, nextIndex: 1 });
    idx = trigger.nextIndex;

    // Simulate a heavy 900ms macOS trackpad inertia decay tail (16ms cadence)
    const inertiaTail = [
      95, 88, 76, 65, 54, 46, 38, 32, 26, 22, 18, 15, 12, 10, 8, 7, 6, 5, 4, 3,
      3, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    ];
    let t = 1032;
    for (const dy of inertiaTail) {
      const res = ctrl.onWheel({ deltaY: dy, now: t, currentIndex: idx, stageCount: 3 });
      expect(res).toEqual({ step: 0, nextIndex: 1 });
      t += 16;
    }
    expect(idx).toBe(1);
  });

  it('advances from Stage 02 to Stage 03 on a second deliberate flick after pause', () => {
    const ctrl = createSnapWheelController();
    let idx = 0;

    // First flick: Stage 0 -> Stage 1
    const s1 = ctrl.onWheel({ deltaY: 90, now: 1000, currentIndex: idx, stageCount: 3 });
    expect(s1).toEqual({ step: 1, nextIndex: 1 });
    idx = s1.nextIndex;

    // Short inertia events absorbed
    expect(ctrl.onWheel({ deltaY: 40, now: 1030, currentIndex: idx, stageCount: 3 }).step).toBe(0);
    expect(ctrl.onWheel({ deltaY: 15, now: 1060, currentIndex: idx, stageCount: 3 }).step).toBe(0);

    // Pause >= 160ms and elapsed >= 480ms -> unlocks cleanly on next deliberate gesture
    const s2a = ctrl.onWheel({ deltaY: 40, now: 1520, currentIndex: idx, stageCount: 3 });
    expect(s2a).toEqual({ step: 0, nextIndex: 1 });

    const s2b = ctrl.onWheel({ deltaY: 45, now: 1540, currentIndex: idx, stageCount: 3 });
    expect(s2b).toEqual({ step: 1, nextIndex: 2 });
    idx = s2b.nextIndex;

    // Reversing back up after minLockMs steps cleanly 2 -> 1
    const back = ctrl.onWheel({ deltaY: -80, now: 2050, currentIndex: idx, stageCount: 3 });
    expect(back).toEqual({ step: -1, nextIndex: 1 });
  });

  it('re-arms on a distinct higher-velocity second flick after 550ms even if trailing tail has not fully stopped', () => {
    const ctrl = createSnapWheelController();
    let idx = 0;

    const s1 = ctrl.onWheel({ deltaY: 85, now: 1000, currentIndex: idx, stageCount: 3 });
    expect(s1).toEqual({ step: 1, nextIndex: 1 });
    idx = s1.nextIndex;

    // Inertia decays down to tiny 4px ticks through 1540ms
    let t = 1040;
    for (const dy of [40, 22, 12, 8, 5, 4]) {
      expect(ctrl.onWheel({ deltaY: dy, now: t, currentIndex: idx, stageCount: 3 }).step).toBe(0);
      t += 90;
    }

    // At t=1600ms (elapsed=600ms >= 550ms), user launches a deliberate new high-velocity flick
    const s2 = ctrl.onWheel({ deltaY: 80, now: 1600, currentIndex: idx, stageCount: 3 });
    expect(s2).toEqual({ step: 1, nextIndex: 2 });
  });

  it('clamps cleanly at stage boundaries without locking out immediate reversal', () => {
    const ctrl = createSnapWheelController();

    // At stage 0, scrolling up does nothing and does not lock
    expect(ctrl.onWheel({ deltaY: -120, now: 1000, currentIndex: 0, stageCount: 2 })).toEqual({
      step: 0,
      nextIndex: 0,
    });

    // Immediately scrolling down works right away
    expect(ctrl.onWheel({ deltaY: 90, now: 1050, currentIndex: 0, stageCount: 2 })).toEqual({
      step: 1,
      nextIndex: 1,
    });
  });
});
