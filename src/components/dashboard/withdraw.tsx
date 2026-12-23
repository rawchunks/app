import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowUpRight, Check, CreditCard, Landmark } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Tooltip } from '@/components/ui/tooltip';
import { usePayouts, type PayoutMethod } from '@/hooks/use-payouts';
import { useMobile } from '@/hooks/use-viewport';
import { warmCheckout } from '@/lib/checkout';
import { credits as formatCredits } from '@/lib/format';
import { MIN_PAYOUT_ATOMICS } from '@/lib/payouts';
import { cn } from '@/lib/utils';
import { CreatorModal, PayoutMethodForm } from './creator';

export function formatFixedUsd(atomics: string | bigint): string {
  const value = typeof atomics === 'bigint' ? atomics : BigInt(atomics || '0');
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const cents = abs / 10_000n;
  const whole = cents / 100n;
  const frac = (cents % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}$${whole.toLocaleString('en-US')}.${frac}`;
}

function atomicsToInputUsd(atomics: bigint): string {
  const cents = atomics > 0n ? atomics / 10_000n : 0n;
  const whole = cents / 100n;
  const frac = (cents % 100n).toString().padStart(2, '0');
  return `${whole}.${frac}`;
}

function parseUsdToAtomics(raw: string): bigint | null {
  let cleaned = raw.trim();
  if (cleaned.startsWith('$')) cleaned = cleaned.slice(1);
  cleaned = cleaned.split(',').join('');
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  const cents = Math.round(parsed * 100);
  if (cents <= 0) return null;
  return BigInt(cents) * 10_000n;
}

function formatPayoutMethod(method: PayoutMethod | null | undefined): {
  isCard: boolean;
  text: string;
} {
  if (!method) return { isCard: false, text: 'LINKED ACCOUNT' };
  const isCard = method.type === 'card';
  const prefix = isCard ? 'CARD' : 'BANK';
  if (method.last4) {
    return { isCard, text: `${prefix} •••• ${method.last4}` };
  }
  if (method.label?.trim()) {
    return { isCard, text: method.label.trim().toUpperCase() };
  }
  return { isCard, text: isCard ? 'DEBIT CARD' : 'BANK ACCOUNT' };
}

function formatShortDate(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function resolveRestrictedMode(currentlyDue: readonly string[] | undefined): 'document' | 'identity' {
  if (
    currentlyDue?.some(
      (item) => item.includes('verification.document') || item.includes('document'),
    )
  ) {
    return 'document';
  }
  return 'identity';
}

export type PayoutsHook = ReturnType<typeof usePayouts>;

export interface CreatorTriggerProps {
  variant: 'profile' | 'dashboard';
  payouts: PayoutsHook;
  isVerifiedOverride?: boolean;
  onOpenRoyalties?: () => void;
}

export const CreatorTrigger: React.FC<CreatorTriggerProps> = ({
  variant,
  payouts,
  isVerifiedOverride = false,
  onOpenRoyalties,
}) => {
  const [creatorOpen, setCreatorOpen] = useState(false);

  const status = payouts.data?.status ?? (isVerifiedOverride ? 'active' : 'unstarted');
  const isCreator = payouts.data
    ? Boolean(payouts.data.isCreator || payouts.data.status === 'active')
    : Boolean(isVerifiedOverride);
  const royaltiesAtomics = payouts.data?.royaltiesAvailableAtomics ?? '0';

  const handleWarmSdk = useCallback(() => {
    if (!isCreator) warmCheckout();
  }, [isCreator]);

  const handleUnlockClick = useCallback(() => {
    if (
      variant === 'dashboard' &&
      status === 'restricted' &&
      payouts.data?.payoutMethod &&
      onOpenRoyalties
    ) {
      onOpenRoyalties();
      return;
    }
    setCreatorOpen(true);
  }, [variant, status, payouts.data?.payoutMethod, onOpenRoyalties]);

  if (isCreator) {
    if (variant === 'profile') {
      return (
        <span className="cyber-badge cyber-badge-primary creator-tier-verified-badge">
          <Check size={11} aria-hidden="true" />
          <span>CREATOR</span>
        </span>
      );
    }
    return (
      <button
        type="button"
        className="dash-royalties-pill"
        onClick={onOpenRoyalties}
      >
        <span className="session-active-indicator" />
        <span>ROYALTIES · {formatFixedUsd(royaltiesAtomics)}</span>
      </button>
    );
  }

  const modalMode =
    status === 'restricted' ? resolveRestrictedMode(payouts.data?.currentlyDue) : 'onboard';

  return (
    <>
      {variant === 'profile' ? (
        <Tooltip
          title="CREATORS TIER · FREE"
          description="Verify once for free to upload custom audio, voices & artwork, and convert royalties to your bank or card."
          position="right"
        >
          <button
            type="button"
            className="creator-tier-unlock-pill"
            onMouseEnter={handleWarmSdk}
            onFocus={handleWarmSdk}
            onClick={handleUnlockClick}
          >
            ✦ UNLOCK CREATORS TIER (FREE!)
          </button>
        </Tooltip>
      ) : (
        <button
          type="button"
          className="dash-royalties-pill dash-creator-unlock-pill"
          onMouseEnter={handleWarmSdk}
          onFocus={handleWarmSdk}
          onClick={handleUnlockClick}
        >
          <span className="dash-creator-label-full">✦ UNLOCK CREATORS TIER (FREE!)</span>
          <span className="dash-creator-label-short">✦ CREATORS (FREE)</span>
        </button>
      )}

      <CreatorModal
        isOpen={creatorOpen}
        onClose={() => setCreatorOpen(false)}
        payouts={payouts}
        mode={modalMode}
      />
    </>
  );
};

export interface WithdrawModalProps {
  isOpen: boolean;
  onClose: () => void;
  payouts: PayoutsHook;
}

export const WithdrawModal: React.FC<WithdrawModalProps> = ({
  isOpen,
  onClose,
  payouts,
}) => {
  const isMobile = useMobile(480);
  const amountFieldId = useId();
  const data = payouts.data;

  const availableAtomics = BigInt(data?.royaltiesAvailableAtomics || '0');
  const minAtomics = BigInt(data?.minPayoutAtomics || MIN_PAYOUT_ATOMICS.toString());
  const isRestricted = data?.status === 'restricted';

  const [amountInput, setAmountInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [managingMethod, setManagingMethod] = useState(false);
  const [verifyModalMode, setVerifyModalMode] = useState<'document' | 'identity' | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = isOpen && !wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (!justOpened) return;
    setError(null);
    setManagingMethod(false);
    setVerifyModalMode(null);
    const defaultAtomics = availableAtomics >= minAtomics ? minAtomics : availableAtomics;
    setAmountInput(
      defaultAtomics > 0n ? atomicsToInputUsd(defaultAtomics) : atomicsToInputUsd(minAtomics),
    );
  }, [isOpen, availableAtomics, minAtomics]);

  const parsedAtomics = useMemo(() => parseUsdToAtomics(amountInput), [amountInput]);
  const belowMin = parsedAtomics !== null && parsedAtomics < minAtomics;
  const overAvail = parsedAtomics !== null && parsedAtomics > availableAtomics;
  const canConvert =
    !isRestricted &&
    parsedAtomics !== null &&
    parsedAtomics >= minAtomics &&
    parsedAtomics <= availableAtomics &&
    availableAtomics >= minAtomics;

  const methodDisplay = useMemo(
    () => formatPayoutMethod(data?.payoutMethod),
    [data?.payoutMethod],
  );

  const recentPayouts = useMemo(
    () => (data?.payouts ?? []).slice(0, isMobile ? 2 : 3),
    [data?.payouts, isMobile],
  );

  const handleManage = () => {
    setError(null);
    warmCheckout();
    setManagingMethod((prev) => !prev);
  };

  const handleVerifyRestricted = () => {
    setError(null);
    warmCheckout();
    setVerifyModalMode(resolveRestrictedMode(data?.currentlyDue));
  };

  const handleMax = () => {
    setError(null);
    setAmountInput(atomicsToInputUsd(availableAtomics));
  };

  const handleConvert = async () => {
    if (!canConvert || !parsedAtomics || payouts.isWithdrawing) return;
    setError(null);
    try {
      await payouts.withdraw(parsedAtomics.toString());
      toast.success(`Converted ${formatFixedUsd(parsedAtomics)} to your payout method`);
      await payouts.refresh(true);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not convert royalties.');
    }
  };

  const convertLabel =
    parsedAtomics && parsedAtomics > 0n ? formatFixedUsd(parsedAtomics) : formatFixedUsd(minAtomics);

  return (
    <>
      <Modal
        isOpen={isOpen && !verifyModalMode}
        onClose={onClose}
        title={managingMethod ? 'PAYOUT METHOD' : 'ROYALTIES'}
        size="md"
        className={cn('session-modal', managingMethod && 'creator-studio-modal')}
      >
        <div className="session-modal-content">
          {managingMethod ? (
            <PayoutMethodForm
              payouts={payouts}
              onCancel={() => setManagingMethod(false)}
              onDone={() => {
                setManagingMethod(false);
                void payouts.refresh(true);
              }}
            />
          ) : (
            <>
              <div className="credits-counter-hero">
                <div className="credits-counter-hero-main">
                  <span className="session-hud-label">CONVERTIBLE ROYALTIES</span>
                  <div className="session-hud-main-stat">
                    <span className="session-hud-number">
                      {formatCredits(availableAtomics.toString())}
                    </span>
                    <span className="session-hud-unit">CR</span>
                    <span className="session-hud-cap">{formatFixedUsd(availableAtomics)}</span>
                  </div>
                </div>
                <span className="cyber-badge cyber-badge-primary creator-tier-verified-badge">
                  <Check size={11} aria-hidden="true" />
                  <span>CREATOR</span>
                </span>
              </div>

              {isRestricted && (
                <div className="royalty-restricted-strip" role="status">
                  <span className="royalty-restricted-text">
                    <AlertTriangle size={13} aria-hidden="true" />
                    <span>Action required before converting royalties.</span>
                  </span>
                  <button
                    type="button"
                    className="royalty-manage-btn"
                    onClick={handleVerifyRestricted}
                  >
                    COMPLETE
                  </button>
                </div>
              )}

              <div className="royalty-method-strip">
                <div className="royalty-method-lead">
                  <span className="royalty-method-label">PAYOUT METHOD</span>
                  <span className="royalty-method-dot" aria-hidden="true">·</span>
                  <span className="royalty-method-val">
                    {methodDisplay.isCard ? (
                      <CreditCard size={13} aria-hidden="true" />
                    ) : (
                      <Landmark size={13} aria-hidden="true" />
                    )}
                    <span>{methodDisplay.text}</span>
                  </span>
                </div>
                <button
                  type="button"
                  className="royalty-manage-btn"
                  onClick={handleManage}
                >
                  MANAGE
                </button>
              </div>

              <div className="session-section">
                <div className="session-section-head">
                  <label className="session-section-label" htmlFor={amountFieldId}>
                    AMOUNT
                  </label>
                  <span className="royalty-min-label">{formatFixedUsd(minAtomics)} minimum</span>
                </div>
                <div className="session-custom-row">
                  <span className="session-custom-prefix">$</span>
                  <input
                    id={amountFieldId}
                    type="text"
                    inputMode="decimal"
                    className="card-input royalty-amount-input"
                    value={amountInput}
                    onChange={(e) => {
                      setError(null);
                      setAmountInput(e.target.value);
                    }}
                    placeholder={atomicsToInputUsd(minAtomics)}
                    disabled={payouts.isWithdrawing || isRestricted}
                  />
                  <button
                    type="button"
                    className="session-pill-btn royalty-max-btn"
                    disabled={availableAtomics <= 0n || payouts.isWithdrawing || isRestricted}
                    onClick={handleMax}
                  >
                    MAX
                  </button>
                </div>
              </div>

              {recentPayouts.length > 0 && (
                <div className="session-section">
                  <div className="session-section-head">
                    <span className="session-section-label">RECENT PAYOUTS</span>
                  </div>
                  <div className="royalty-history-list">
                    {recentPayouts.map((item) => {
                      const suffix = item.last4
                        ? ` · •••• ${item.last4}`
                        : item.destinationLabel
                          ? ` · ${item.destinationLabel}`
                          : '';
                      const statusUpper = String(item.status || 'PENDING').toUpperCase();
                      return (
                        <div key={item.id} className="royalty-history-row">
                          <span className="royalty-history-left">
                            {formatShortDate(item.createdAt)}
                            {suffix}
                          </span>
                          <span className="royalty-history-right">
                            <span className="royalty-history-amt">
                              {formatFixedUsd(item.amountAtomics)}
                            </span>
                            <span
                              className={cn(
                                'royalty-paid-tag',
                                statusUpper === 'FAILED' && 'is-failed',
                                statusUpper !== 'PAID' && statusUpper !== 'FAILED' && 'is-pending',
                              )}
                            >
                              {statusUpper}
                            </span>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {(error || overAvail || belowMin) && (
                <div className="alert alert-error" role="alert">
                  <span>
                    {error ??
                      (overAvail
                        ? `Amount exceeds available royalties (${formatFixedUsd(availableAtomics)}).`
                        : `Minimum conversion is ${formatFixedUsd(minAtomics)}.`)}
                  </span>
                </div>
              )}

              <div className="card-actions-footer">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={payouts.isWithdrawing}
                  onClick={onClose}
                >
                  CLOSE
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  className="btn-solid"
                  disabled={!canConvert || payouts.isWithdrawing}
                  onClick={() => void handleConvert()}
                >
                  <ArrowUpRight size={12} aria-hidden="true" />
                  <span>{payouts.isWithdrawing ? 'CONVERTING…' : `CONVERT ${convertLabel}`}</span>
                </Button>
              </div>
            </>
          )}
        </div>
      </Modal>

      <CreatorModal
        isOpen={Boolean(isOpen && verifyModalMode)}
        onClose={() => setVerifyModalMode(null)}
        payouts={payouts}
        mode={verifyModalMode ?? 'identity'}
      />
    </>
  );
};
