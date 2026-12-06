import React, { useState } from 'react';
import {
  Check,
  Clock,
  Copy,
  Key,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import { NetworkGlyph } from '@/components/auth/network';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import type { SessionState } from '@/hooks/use-session';
import { creditLabel } from '@/lib/credits';
import {
  address as formatAddress,
  credits as formatCredits,
  remaining as formatTimeRemaining,
} from '@/lib/format';

function formatExpiry(expiresAt: number | null): string {
  return expiresAt
    ? new Date(expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '—';
}

export interface SessionStatusProps {
  session: SessionState;
  chainName?: string;
  onRefresh: () => Promise<void>;
  onEnd: () => Promise<void>;
  onBack: () => void;
}

export const SessionStatus: React.FC<SessionStatusProps> = ({
  session,
  chainName,
  onRefresh,
  onEnd,
  onBack,
}) => {
  const [isEnding, setIsEnding] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);

  const remainingNum = Number(session.budgetRemaining || 0);
  const limitNum = Number(session.budgetLimit || 1);
  const percentRemaining =
    limitNum > 0 ? Math.max(0, Math.min(100, Math.round((remainingNum / limitNum) * 100))) : 0;

  const handleCopyKey = async () => {
    if (!session.keyId) return;
    try {
      await navigator.clipboard.writeText(session.keyId);
      setCopiedKey(true);
      toast.success('Session Key ID copied');
      setTimeout(() => setCopiedKey(false), 2000);
    } catch {
      toast.error('Failed to copy key');
    }
  };

  const handleEnd = async () => {
    setIsEnding(true);
    try {
      await onEnd();
      toast.success('Session ended');
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : 'Failed to end session');
    } finally {
      setIsEnding(false);
    }
  };

  return (
    <div className="session-tab-panel">
      <div className="session-hud-card">
        <div className="session-hud-header">
          <div className="session-hud-badges">
            <Badge variant="secondary">
              <span className="session-active-indicator" /> ACTIVE SESSION
            </Badge>
            <Badge variant="muted">
              <NetworkGlyph network={session.network} name={chainName} />
              <span>{chainName || session.network}</span>
            </Badge>
          </div>
          <Tooltip title="Refresh Budget" position="bottom">
            <button
              type="button"
              className="session-hud-refresh-btn"
              onClick={() => void onRefresh()}
              aria-label="Refresh live budget"
            >
              <RefreshCw size={12} />
            </button>
          </Tooltip>
        </div>

        <div
          className="session-hud-budget-block"
          data-guide="funding.usdc-status"
          tabIndex={-1}
          aria-label="Remaining session budget"
        >
          <span className="session-hud-label">AVAILABLE BUDGET</span>
          <div className="session-hud-main-stat">
            <span className="session-hud-number">{formatCredits(session.budgetRemaining)}</span>
            <span className="session-hud-unit">CREDITS</span>
          </div>
          <span className="session-hud-cap">
            Limit: {creditLabel(session.budgetLimit)} · Used: {formatCredits(session.budgetUsed)} ·
            Reserved: {formatCredits(session.budgetLocked)}
          </span>
        </div>

        <div className="session-meter-container">
          <div
            className="session-meter-track"
            role="progressbar"
            aria-valuenow={percentRemaining}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className="session-meter-fill"
              style={{ '--meter-pct': `${percentRemaining}%` } as React.CSSProperties}
            />
          </div>
          <div className="session-meter-footer">
            <span>REMAINING: {percentRemaining}%</span>
            <span>SPENT: {formatCredits(session.budgetUsed)}</span>
          </div>
        </div>
      </div>

      <div className="session-grid">
        <div className="session-grid-item">
          <div className="session-grid-item-head">
            <Clock className="session-grid-item-icon" size={12} />
            <span>EXPIRATION</span>
          </div>
          <span className="session-grid-item-value">{formatExpiry(session.expiresAt)}</span>
          <span className="session-grid-item-sub">{formatTimeRemaining(session.expiresAt)}</span>
        </div>

        <div className="session-grid-item">
          <div className="session-grid-item-head">
            <Zap className="session-grid-item-icon" size={12} />
            <span>SPENDING</span>
          </div>
          <span className="session-grid-item-value session-grid-item-value-primary">INSTANT</span>
          <span className="session-grid-item-sub">Approved up to cap</span>
        </div>

        <div className="session-grid-item">
          <div className="session-grid-item-head">
            <ShieldCheck className="session-grid-item-icon" size={12} />
            <span>NETWORK</span>
          </div>
          <span
            className="session-grid-item-value"
            data-guide="funding.network-status"
            tabIndex={-1}
          >
            {chainName || session.network}
          </span>
          <span className="session-grid-item-sub">Scoped to this chain</span>
        </div>

        <div className="session-grid-item">
          <div className="session-grid-item-head">
            <Key className="session-grid-item-icon" size={12} />
            <span>SESSION KEY</span>
          </div>
          <div className="session-key-row">
            <span className="session-grid-item-value">
              {session.keyId ? formatAddress(session.keyId) : '—'}
            </span>
            {session.keyId && (
              <Tooltip title="Copy Key ID" position="top">
                <button
                  type="button"
                  className="session-icon-action-btn"
                  onClick={() => void handleCopyKey()}
                  aria-label="Copy Key ID"
                >
                  {copiedKey ? (
                    <Check size={12} className="session-grid-item-value-primary" />
                  ) : (
                    <Copy size={12} />
                  )}
                </button>
              </Tooltip>
            )}
          </div>
          <span className="session-grid-item-sub">Active key ID</span>
        </div>
      </div>

      <div className="session-actions-footer">
        <Button variant="ghost" size="sm" onClick={onBack}>
          ← CREDITS
        </Button>
        <div className="session-actions-btns">
          <Button
            variant="danger"
            size="sm"
            disabled={isEnding}
            onClick={() => void handleEnd()}
          >
            <LogOut size={13} />
            {isEnding ? 'ENDING...' : 'END SESSION'}
          </Button>
        </div>
      </div>
    </div>
  );
};
