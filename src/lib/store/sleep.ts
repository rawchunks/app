export type SleepTimerMode = '5' | '15' | '30' | 'track' | 'queue';

export interface SleepTimerState {
  mode: SleepTimerMode;
  endsAtMs: number | null;
  label: string;
}

export interface SleepTimerPrompt {
  mode: SleepTimerMode;
  label: string;
  expiredAt: number;
}

export interface SleepSlice {
  sleepTimer: SleepTimerState | null;
  sleepTimerPrompt: SleepTimerPrompt | null;
}

export const SLEEP_TIMER_EXPIRED_KEY = 'sleep-timer-expired';

const VALID_MODES: readonly SleepTimerMode[] = ['5', '15', '30', 'track', 'queue'];

export function readInitialSleepPrompt(): SleepTimerPrompt | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(SLEEP_TIMER_EXPIRED_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SleepTimerPrompt;
    if (
      parsed &&
      VALID_MODES.includes(parsed.mode) &&
      typeof parsed.label === 'string' &&
      typeof parsed.expiredAt === 'number' &&
      Date.now() - parsed.expiredAt < 24 * 60 * 60 * 1000
    ) {
      return parsed;
    }
    localStorage.removeItem(SLEEP_TIMER_EXPIRED_KEY);
  } catch { /* Ignore storage errors */ }
  return null;
}

export function readSleepPromptFallback(): SleepTimerPrompt | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(SLEEP_TIMER_EXPIRED_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SleepTimerPrompt;
    if (parsed?.mode && parsed?.label) return parsed;
  } catch { /* Ignore */ }
  return null;
}

export function getSleepTimerLabel(mode: SleepTimerMode, hasActivePlaylist: boolean): string {
  if (mode === '5') return '5 MIN';
  if (mode === '15') return '15 MIN';
  if (mode === '30') return '30 MIN';
  if (mode === 'track') return 'END OF TRACK';
  return hasActivePlaylist ? 'END OF PLAYLIST' : 'END OF QUEUE';
}

export interface SleepHost {
  get: () => {
    sleepTimer: SleepTimerState | null;
    sleepTimerPrompt: SleepTimerPrompt | null;
    activePlaylistId: string | null;
    isPlaying: boolean;
  };
  set: (partial: Partial<SleepSlice>) => void;
  pausePlayback: () => void;
}

export function createSleepController(host: SleepHost) {
  let timeout: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
    }
  };

  const expireSleepTimer = (pauseAudio = true) => {
    clearTimer();
    const expired = host.get().sleepTimer;
    host.set({ sleepTimer: null });
    if (expired && typeof window !== 'undefined') {
      try {
        const promptData: SleepTimerPrompt = {
          mode: expired.mode,
          label: expired.label,
          expiredAt: Date.now(),
        };
        localStorage.setItem(SLEEP_TIMER_EXPIRED_KEY, JSON.stringify(promptData));
      } catch { /* Ignore */ }
    }
    if (pauseAudio && host.get().isPlaying) {
      host.pausePlayback();
    }
  };

  const setSleepTimer = (mode: SleepTimerMode | null) => {
    clearTimer();
    if (!mode) {
      host.set({ sleepTimer: null });
      return;
    }

    const label = getSleepTimerLabel(mode, Boolean(host.get().activePlaylistId));
    const isMinutes = mode === '5' || mode === '15' || mode === '30';
    const durationMs = isMinutes ? Number(mode) * 60_000 : null;
    const endsAtMs = durationMs ? Date.now() + durationMs : null;

    if (durationMs) {
      timeout = setTimeout(() => {
        expireSleepTimer(true);
      }, durationMs);
    }

    if (typeof window !== 'undefined') {
      try {
        localStorage.removeItem(SLEEP_TIMER_EXPIRED_KEY);
      } catch { /* Ignore */ }
    }

    host.set({
      sleepTimer: { mode, endsAtMs, label },
      sleepTimerPrompt: null,
    });
  };

  const reactivateSleepTimer = () => {
    const prompt = host.get().sleepTimerPrompt;
    if (!prompt) return;
    setSleepTimer(prompt.mode);
  };

  const dismissSleepTimerPrompt = () => {
    if (typeof window !== 'undefined') {
      try {
        localStorage.removeItem(SLEEP_TIMER_EXPIRED_KEY);
      } catch { /* Ignore */ }
    }
    if (host.get().sleepTimerPrompt) {
      host.set({ sleepTimerPrompt: null });
    }
  };

  return {
    expireSleepTimer,
    setSleepTimer,
    reactivateSleepTimer,
    dismissSleepTimerPrompt,
    clearTimer,
  };
}
