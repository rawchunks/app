import React, { useEffect, useState } from 'react';
import { ArrowLeft, Check, Timer, X } from 'lucide-react';
import {
  store,
  type SleepTimerMode,
  type SleepTimerPrompt,
  type SleepTimerState,
} from '@/lib/store';

export interface SleepPanelProps {
  sleepTimer: SleepTimerState | null;
  hasActivePlaylist: boolean;
  onBack: () => void;
}

export const SleepPanel: React.FC<SleepPanelProps> = ({
  sleepTimer,
  hasActivePlaylist,
  onBack,
}) => {
  const [sleepNowMs, setSleepNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!sleepTimer) return;
    setSleepNowMs(Date.now());
    const id = window.setInterval(() => setSleepNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [sleepTimer]);

  const endOfQueueLabel = hasActivePlaylist ? 'End of playlist' : 'End of queue';
  const sleepPresets: Array<{ mode: SleepTimerMode; label: string }> = [
    { mode: '5', label: '5 minutes' },
    { mode: '15', label: '15 minutes' },
    { mode: '30', label: '30 minutes' },
    { mode: 'track', label: 'End of track' },
    { mode: 'queue', label: endOfQueueLabel },
  ];

  const sleepRemainingText = (() => {
    if (!sleepTimer) return null;
    if (sleepTimer.endsAtMs) {
      const remainingMs = Math.max(0, sleepTimer.endsAtMs - sleepNowMs);
      const remainingMin = Math.max(1, Math.ceil(remainingMs / 60000));
      return `${remainingMin} ${remainingMin === 1 ? 'minute' : 'minutes'} left`;
    }
    if (sleepTimer.mode === 'track') {
      const liveState = store.getState();
      if (liveState.duration > 0) {
        const remSec = Math.max(0, liveState.duration - liveState.playhead);
        const remMin = Math.max(1, Math.ceil(remSec / 60));
        return `${remMin} ${remMin === 1 ? 'minute' : 'minutes'} left (End of track)`;
      }
      return 'End of track left';
    }
    return `${endOfQueueLabel} left`;
  })();

  return (
    <>
      <div className="player-queue-header">
        <button
          type="button"
          className="player-sleep-back-btn"
          onClick={onBack}
          aria-label="Back to Queue"
        >
          <ArrowLeft size={12} />
          <span className="player-queue-title">SLEEP TIMER</span>
        </button>
        {sleepTimer && sleepRemainingText && (
          <div className="player-queue-sleep-status">
            <span className="player-sleep-remaining-badge">{sleepRemainingText}</span>
            <button
              type="button"
              className="player-queue-sleep-off-btn"
              onClick={() => {
                store.setSleepTimer(null);
                onBack();
              }}
            >
              OFF
            </button>
          </div>
        )}
      </div>

      <div className="player-sleep-step-body" role="region" aria-label="Sleep Timer Options">
        {sleepPresets.map((opt) => {
          const isSelected = sleepTimer?.mode === opt.mode;
          return (
            <button
              key={opt.mode}
              type="button"
              className={`player-queue-sleep-pill player-sleep-step-option ${isSelected ? 'active' : ''}`}
              onClick={() => {
                store.setSleepTimer(opt.mode);
                onBack();
              }}
            >
              <span>{opt.label}</span>
              {isSelected && <Check size={12} />}
            </button>
          );
        })}
      </div>
    </>
  );
};

export interface SleepReactivatePromptProps {
  prompt: SleepTimerPrompt;
}

export const SleepReactivatePrompt: React.FC<SleepReactivatePromptProps> = ({ prompt }) => (
  <div
    className="player-sleep-reactivate-prompt"
    role="status"
    aria-live="polite"
    aria-label="Reactivate Sleep timer?"
  >
    <div className="player-sleep-reactivate-info">
      <Timer size={14} className="player-sleep-reactivate-icon" />
      <div className="player-sleep-reactivate-text">
        <span className="player-sleep-reactivate-title">Reactivate Sleep timer?</span>
        <span className="player-sleep-reactivate-sub">
          Resume {prompt.label.toLowerCase()} timer
        </span>
      </div>
    </div>
    <div className="player-sleep-reactivate-actions">
      <button
        type="button"
        className="player-sleep-reactivate-btn primary"
        onClick={() => store.reactivateSleepTimer()}
      >
        REACTIVATE
      </button>
      <button
        type="button"
        className="player-sleep-reactivate-btn ghost"
        onClick={() => store.dismissSleepTimerPrompt()}
        aria-label="Dismiss sleep timer prompt"
      >
        <X size={12} />
      </button>
    </div>
  </div>
);
