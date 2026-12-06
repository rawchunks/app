import React, { useState, useEffect, useMemo } from 'react';
import { readTheme } from '@/lib/theme';
import { useMedia, useViewport } from '@/hooks/use-viewport';

export interface Line {
  x: number;
  height: number;
  opacity: number;
  color: string;
  top: number;
  width: number;
  jitter: number;
}

export interface Props {
  children?: React.ReactNode;
  text?: string;
  intensity?: 'low' | 'medium' | 'high';
  animated?: boolean;
  className?: string;
}

const CHARS = '!@#$%^&*()_+-=[]{}|;:,.<>?~/\\01';

/** Deterministic pseudo-random unit scalar in [0, 1) so render stays 100% pure. */
function hashUnit(seed: number): number {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

const GlitchText: React.FC<{
  text: string;
  intensity: 'low' | 'medium' | 'high';
  animated: boolean;
  reducedMotion: boolean;
  className: string;
}> = ({ text, intensity, animated, reducedMotion, className }) => {
  const [displayText, setDisplayText] = useState(text);

  useEffect(() => {
    setDisplayText(text);
    if (!animated || reducedMotion) return;

    let resetTimer: ReturnType<typeof setTimeout> | null = null;
    const handleVisibility = () => {
      if (document.hidden) {
        if (resetTimer) {
          clearTimeout(resetTimer);
          resetTimer = null;
        }
        setDisplayText(text);
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    const freq = intensity === 'low' ? 3500 : intensity === 'high' ? 1200 : 2200;
    const interval = setInterval(() => {
      if (document.hidden) return;
      if (Math.random() < 0.25) {
        const glitched = text
          .split('')
          .map((ch) => {
            if (ch === ' ') return ' ';
            return Math.random() < 0.25 ? CHARS[Math.floor(Math.random() * CHARS.length)] : ch;
          })
          .join('');

        setDisplayText(glitched);
        if (resetTimer) clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
          resetTimer = null;
          setDisplayText(text);
        }, 140);
      }
    }, freq);

    return () => {
      clearInterval(interval);
      if (resetTimer) clearTimeout(resetTimer);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [text, intensity, animated, reducedMotion]);

  return (
    <span className={`glitch-text-only ${className}`.trim()}>
      <span className="sr-only">{text}</span>
      <span aria-hidden="true">{reducedMotion || !animated ? text : displayText}</span>
    </span>
  );
};

const GlitchContainer: React.FC<{
  children?: React.ReactNode;
  intensity: 'low' | 'medium' | 'high';
  animated: boolean;
  reducedMotion: boolean;
  className: string;
}> = ({ children, intensity, animated, reducedMotion, className }) => {
  const { width, height } = useViewport();
  const [pulseSeed, setPulseSeed] = useState<number | null>(null);

  const lines = useMemo(() => {
    const palette = readTheme();
    const count = intensity === 'low' ? 4 : intensity === 'high' ? 12 : 7;
    const seedBase = intensity === 'low' ? 11 : intensity === 'high' ? 37 : 23;
    const arr: Line[] = [];
    for (let i = 0; i < count; i++) {
      const s = seedBase + i * 17;
      const colIdx = Math.floor(hashUnit(s + 1) * 3);
      const color = colIdx === 0 ? palette.primary : colIdx === 1 ? palette.secondary : palette.accent;
      arr.push({
        x: hashUnit(s + 2) * width,
        top: hashUnit(s + 3) * height,
        height: hashUnit(s + 4) * 80 + 30,
        width: hashUnit(s + 5) < 0.8 ? 1 : 2.5,
        opacity: hashUnit(s + 6) * 0.4 + 0.1,
        jitter: hashUnit(s + 7) * 16 - 8,
        color,
      });
    }
    return arr;
  }, [intensity, width, height]);

  useEffect(() => {
    if (!animated || reducedMotion) {
      setPulseSeed(null);
      return;
    }
    let resetTimer: ReturnType<typeof setTimeout> | null = null;
    let tick = 1;
    const interval = setInterval(() => {
      if (document.hidden) return;
      if (Math.random() < 0.03) {
        setPulseSeed(tick++);
        if (resetTimer) clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
          resetTimer = null;
          setPulseSeed(null);
        }, 180);
      }
    }, 2500);
    return () => {
      clearInterval(interval);
      if (resetTimer) clearTimeout(resetTimer);
    };
  }, [animated, reducedMotion]);

  const active = pulseSeed !== null;

  return (
    <div className={`glitch-box-container ${className}`.trim()}>
      {!reducedMotion &&
        lines.map((l, idx) => {
          const offset = active ? (hashUnit((pulseSeed ?? 0) * 31 + idx) * 16 - 8) : 0;
          return (
            <div
              key={idx}
              aria-hidden="true"
              className="glitch-visual-line"
              style={
                {
                  '--line-left': `${l.x + offset}px`,
                  '--line-top': `${l.top}px`,
                  '--line-w': `${l.width}px`,
                  '--line-h': `${l.height}px`,
                  '--line-bg': l.color,
                  '--line-opacity': active ? l.opacity * 2 : l.opacity * 0.4,
                } as React.CSSProperties
              }
            />
          );
        })}

      <div className="glitch-inner-content">{children}</div>
    </div>
  );
};

export const Glitch: React.FC<Props> = ({
  children,
  text,
  intensity = 'medium',
  animated = true,
  className = '',
}) => {
  const reducedMotion = useMedia('(prefers-reduced-motion: reduce)');

  if (text !== undefined && !children) {
    return (
      <GlitchText
        text={text}
        intensity={intensity}
        animated={animated}
        reducedMotion={reducedMotion}
        className={className}
      />
    );
  }

  return (
    <GlitchContainer
      intensity={intensity}
      animated={animated}
      reducedMotion={reducedMotion}
      className={className}
    >
      {children}
    </GlitchContainer>
  );
};
