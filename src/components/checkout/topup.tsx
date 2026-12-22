import React, { useEffect, useMemo, useState } from 'react';
import { CreditCard, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { useSession } from '@/hooks/use-session';
import {
  detectBrowserCurrency,
  getCheckoutConfig,
  type CheckoutConfig,
  type CheckoutCurrency,
  type CheckoutPack,
  type CheckoutSessionStatus,
} from '@/lib/checkout';
import { type CheckoutIntent } from '@/lib/credits';
import { openGate } from '@/lib/gate';
import { Pay } from './pay';

export type CardCheckoutIntent =
  | CheckoutIntent
  | {
      kind: 'license';
      songId: string;
      title: string;
      priceUsd: number;
    };

export interface CardCheckoutProps {
  intent?: CardCheckoutIntent;
  active?: boolean;
  cancelLabel?: string;
  compact?: boolean;
  onComplete: (status?: CheckoutSessionStatus) => Promise<void> | void;
  onCancel: () => void;
  onSwitchCrypto?: () => void;
  onAuthRedirect?: () => void;
}

function defaultPackId(packs: readonly CheckoutPack[]): string {
  const popular = packs.find((p) => p.popular) ?? packs.find((p) => p.id === 'usd-25');
  return popular?.id ?? packs[0]?.id ?? 'usd-25';
}

export const CardCheckout: React.FC<CardCheckoutProps> = ({
  intent = { kind: 'balance' },
  active = true,
  cancelLabel = 'CANCEL',
  compact = false,
  onComplete,
  onCancel,
  onSwitchCrypto,
  onAuthRedirect,
}) => {
  const { credits, creditOwner, refreshCredits } = useSession();
  const { userAddress, readAddress } = useSelectedUserAddress();
  const owner = creditOwner ?? userAddress ?? readAddress ?? null;

  const [config, setConfig] = useState<CheckoutConfig | null>(null);
  const [selectedCurrency, setSelectedCurrency] = useState<CheckoutCurrency | undefined>(() =>
    detectBrowserCurrency(),
  );

  useEffect(() => {
    let cancelled = false;
    void getCheckoutConfig()
      .then((cfg) => {
        if (!cancelled) {
          setConfig(cfg);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const packs = useMemo<readonly CheckoutPack[]>(
    () => (config?.packs && config.packs.length > 0 ? config.packs : credits.packs),
    [config?.packs, credits.packs],
  );

  const [packId, setPackId] = useState<string>(() => defaultPackId(packs));

  useEffect(() => {
    if (packs.length === 0) return;
    if (!packs.some((p) => p.id === packId)) {
      setPackId(defaultPackId(packs));
    }
  }, [packs, packId]);

  const pack = packs.find((p) => p.id === packId) ?? packs[0];
  const eurUnitCents = config?.eurUnitCents ?? null;
  const pricing = config?.pricing;

  if (!owner) {
    const loginUsd =
      intent.kind === 'license'
        ? intent.priceUsd.toFixed(2)
        : pack
          ? String(Number(pack.usd))
          : '';
    return (
      <div className={compact ? 'card-topup-wrap' : 'session-modal-content'}>
        {!compact && (
          <div className="session-info-strip">
            <CreditCard className="session-info-icon" size={16} />
            <div className="session-info-text">
              <span className="session-info-title">
                {intent.kind === 'license' ? 'BUY LICENSE' : 'ADD CREDITS'}
              </span>
              <span className="session-info-desc">
                Pay with card, Apple Pay, or Google Pay.
              </span>
            </div>
          </div>
        )}
        <div className="session-notice-strip">
          <ShieldCheck className="session-notice-icon" size={14} />
          <span>
            {intent.kind === 'license'
              ? 'Sign in to buy this license.'
              : 'Sign in to add credits.'}
          </span>
        </div>
        <div className="session-actions-footer">
          <div className="session-actions-btns">
            <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
              {cancelLabel}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              className="btn-solid"
              onClick={() => {
                (onAuthRedirect ?? onCancel)();
                void openGate({
                  steps: ['login', 'terms', 'funding'],
                  funding: 'card',
                  force: true,
                });
              }}
            >
              {intent.kind === 'license'
                ? 'SIGN IN TO CONTINUE'
                : loginUsd
                  ? `SIGN IN · $${loginUsd}`
                  : 'SIGN IN'}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (intent.kind === 'license') {
    return (
      <div className={compact ? 'card-topup-wrap' : 'session-modal-content'}>
        <Pay
          purpose="license"
          owner={owner}
          songId={intent.songId}
          currency={selectedCurrency}
          eurUnitCents={eurUnitCents}
          onSelectCurrency={eurUnitCents ? setSelectedCurrency : undefined}
          itemLabel={intent.title}
          itemValue={`$${intent.priceUsd.toFixed(2)}`}
          fallbackUsd={intent.priceUsd}
          notice="80% to the creator · 20% to Rawchunks."
          cancelLabel={cancelLabel}
          active={active}
          onFulfilled={async (status) => {
            await onComplete(status);
          }}
          onCancel={onCancel}
          onSwitchCrypto={onSwitchCrypto}
        />
      </div>
    );
  }

  const fallbackUsd = pack ? Number(pack.usd) || 25 : 25;

  return (
    <div className={compact ? 'card-topup-wrap' : 'session-modal-content'}>
      <Pay
        purpose="topup"
        owner={owner}
        packs={packs}
        packId={pack?.id ?? packId}
        onSelectPack={setPackId}
        currency={selectedCurrency}
        eurUnitCents={eurUnitCents}
        pricing={pricing}
        onSelectCurrency={eurUnitCents ? setSelectedCurrency : undefined}
        itemLabel="Credits"
        fallbackUsd={fallbackUsd}
        notice="100 CR = $1.00 · Credits never expire."
        cancelLabel={cancelLabel}
        active={active}
        onSettled={async () => {
          try {
            await refreshCredits();
          } catch (err) {
            console.warn('[topup] Credit refresh failed after payment:', err);
          }
          toast.success('Credits added to your balance');
        }}
        onFulfilled={async (status) => {
          await onComplete(status);
        }}
        onCancel={onCancel}
        onSwitchCrypto={onSwitchCrypto}
      />
    </div>
  );
};
