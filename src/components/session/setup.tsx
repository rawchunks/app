import React, { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { NetworkSelector } from '@/components/auth/network';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { creditLabel } from '@/lib/credits';
import { openGate } from '@/lib/gate';
import { cn } from '@/lib/utils';

const BUDGET_PRESETS = [
  { label: '100 ($1)', value: '1000000' },
  { label: '500 ($5)', value: '5000000' },
  { label: '1K ($10)', value: '10000000' },
  { label: '2.5K ($25)', value: '25000000' },
  { label: '5K ($50)', value: '50000000' },
] as const;

const DURATION_PRESETS = [
  { label: '1 HOUR', hours: 1, desc: 'Quick session' },
  { label: '6 HOURS', hours: 6, desc: 'Extended production' },
  { label: '24 HOURS', hours: 24, desc: 'Full day pass' },
  { label: '7 DAYS', hours: 168, desc: 'Weekly pass' },
] as const;

export interface SessionSetupProps {
  displayAddress: string | null;
  assetSymbol: string;
  currentBalance: string;
  balanceLoading: boolean;
  isCreating: boolean;
  error: string | null;
  onStart: (budgetWei: string, durationHours: number) => Promise<unknown>;
  onDone: () => void;
  onCancel: () => void;
  onBack: () => void;
}

export const SessionSetup: React.FC<SessionSetupProps> = ({
  displayAddress,
  assetSymbol,
  currentBalance,
  balanceLoading,
  isCreating,
  error,
  onStart,
  onDone,
  onCancel,
  onBack,
}) => {
  const [selectedBudgetPreset, setSelectedBudgetPreset] = useState<string>('10000000');
  const [customBudget, setCustomBudget] = useState<string>('');
  const [duration, setDuration] = useState<number>(24);

  const effectiveBudgetWei = customBudget.trim()
    ? Math.floor(Math.max(0, parseFloat(customBudget) || 0) * 10_000).toString()
    : selectedBudgetPreset;

  const handleStartSession = async () => {
    if (!displayAddress) {
      onCancel();
      void openGate({
        steps: ['login', 'terms', 'funding'],
        funding: 'usdc',
        reason: 'Sign in to start a crypto session.',
        force: true,
      });
      return;
    }
    const budgetVal = Number(effectiveBudgetWei) / 1_000_000;
    if (Number.isNaN(budgetVal) || budgetVal <= 0) {
      toast.error('Enter a valid budget amount');
      return;
    }
    try {
      await onStart(effectiveBudgetWei, duration);
      toast.success('Session activated');
      onDone();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : 'Failed to activate session');
    }
  };

  return (
    <div className="session-tab-panel">
      <div className="session-balance-strip">
        <div className="session-balance-chain" data-guide="funding.usdc-setup">
          <span>CHAIN</span>
          <NetworkSelector />
        </div>
        <div className="session-balance-val">
          {balanceLoading ? 'CHECKING...' : `$${currentBalance} ${assetSymbol}`}
        </div>
      </div>

      <div className="session-section">
        <div className="session-section-head">
          <span className="session-section-label">BUDGET CAP</span>
          <span className="session-section-val">{creditLabel(effectiveBudgetWei)}</span>
        </div>
        <div className="session-pills-row">
          {BUDGET_PRESETS.map((preset) => {
            const isSelected = !customBudget.trim() && selectedBudgetPreset === preset.value;
            return (
              <button
                key={preset.value}
                type="button"
                className={cn('session-pill-btn', isSelected && 'active')}
                onClick={() => {
                  setSelectedBudgetPreset(preset.value);
                  setCustomBudget('');
                }}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
        <div className="session-custom-row" data-guide="funding.budget">
          <span className="session-custom-prefix">#</span>
          <input
            type="number"
            min="1"
            step="1"
            className="cyber-input-field"
            placeholder="Custom Credits amount (100 = $1.00)"
            value={customBudget}
            onChange={(e) => setCustomBudget(e.target.value)}
          />
        </div>
      </div>

      <div className="session-section">
        <span className="session-section-label">DURATION</span>
        <div className="session-duration-pills">
          {DURATION_PRESETS.map((dur) => {
            const isSelected = duration === dur.hours;
            return (
              <Tooltip key={dur.hours} title={dur.desc}>
                <button
                  type="button"
                  className={cn('session-duration-btn', isSelected && 'active')}
                  onClick={() => setDuration(dur.hours)}
                >
                  {dur.label}
                </button>
              </Tooltip>
            );
          })}
        </div>
      </div>

      <div className="session-notice-strip">
        <ShieldCheck className="session-notice-icon" size={14} />
        <span>Funds remain in your wallet until spent. End anytime.</span>
      </div>

      {error && (
        <div className="alert alert-error" role="alert">
          <span>{error}</span>
        </div>
      )}

      <div className="session-actions-footer">
        <Button variant="ghost" size="sm" onClick={onBack} disabled={isCreating}>
          ← CREDITS
        </Button>
        <div className="session-actions-btns">
          <Button
            variant="primary"
            size="sm"
            className="btn-solid"
            disabled={isCreating}
            onClick={() => void handleStartSession()}
          >
            {isCreating ? 'STARTING...' : !displayAddress ? 'SIGN IN TO START' : 'START SESSION'}
          </Button>
        </div>
      </div>
    </div>
  );
};
