import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import type { Appearance } from '@stripe/stripe-js';
import {
  createCheckoutSession,
  formatActionablePaymentError,
  getOrCreateTopupSession,
  invalidateWarmTopupSession,
  type CheckoutCurrency,
  type CheckoutPack,
  type CheckoutPricing,
  type CheckoutSessionStatus,
  type CreatedCheckoutSession,
} from '@/lib/checkout';
import { credits as formatCredits } from '@/lib/format';
import { cn } from '@/lib/utils';

function packUsdCents(pack: CheckoutPack | undefined): number {
  if (!pack) return 0;
  if (typeof pack.amountCents === 'number' && Number.isFinite(pack.amountCents) && pack.amountCents > 0) {
    return Math.round(pack.amountCents);
  }
  const parsed = Number.parseFloat(String(pack.usd ?? '0'));
  if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed * 100);
  const atomics = BigInt(pack.amountAtomics || '0');
  return Number(atomics / 10_000n);
}

function formatMinorUnits(cents: number, currency: CheckoutCurrency): string {
  const symbol = currency === 'eur' ? '€' : '$';
  return `${symbol}${(cents / 100).toFixed(2)}`;
}

function formatPackPrice(
  pack: CheckoutPack,
  currency: CheckoutCurrency,
  eurUnitCents?: number | null,
): string {
  const usdCents = packUsdCents(pack);
  if (currency === 'eur') {
    const eurCents =
      typeof pack.eurCents === 'number' && pack.eurCents > 0
        ? pack.eurCents
        : eurUnitCents && eurUnitCents > 0
          ? Math.round((usdCents / 100) * eurUnitCents)
          : null;
    if (eurCents && eurCents > 0) {
      return formatMinorUnits(eurCents, 'eur');
    }
  }
  return formatMinorUnits(usdCents, 'usd');
}

function formatPackUtility(pack: CheckoutPack, pricing?: CheckoutPricing): string | null {
  if (!pricing) return null;
  if (pricing.generationMasterCents <= 0 || pricing.editCents <= 0) return null;
  const usdCents = packUsdCents(pack);
  if (usdCents <= 0) return null;
  const masterTracks = Math.floor(usdCents / pricing.generationMasterCents);
  const edits = Math.floor(usdCents / pricing.editCents);
  if (masterTracks <= 0 && edits <= 0) return null;
  return `~${masterTracks.toLocaleString('en-US')} master tracks · ${edits.toLocaleString('en-US')} edits`;
}

export const STUDIO_DARK_APPEARANCE: Appearance = {
  theme: 'night',
  labels: 'above',
  variables: {
    colorPrimary: '#00ff41',
    colorBackground: '#0c0c0e',
    colorText: '#f4f4f6',
    colorTextSecondary: '#9a9aa6',
    colorTextPlaceholder: '#62626d',
    colorDanger: '#ff2a6d',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif',
    fontSizeBase: '13px',
    fontSizeSm: '12px',
    spacingUnit: '3px',
    spacingGridRow: '9px',
    spacingGridColumn: '10px',
    borderRadius: '6px',
    focusBoxShadow: '0 0 0 1px rgba(0, 255, 65, 0.35)',
    focusOutline: 'none',
  },
  rules: {
    '.Input': {
      backgroundColor: '#121215',
      border: '1px solid #232329',
      color: '#f4f4f6',
      boxShadow: 'none',
      padding: '9px 11px',
      fontSize: '13px',
    },
    '.Input:hover': {
      borderColor: '#34343e',
    },
    '.Input:focus': {
      borderColor: '#00ff41',
      boxShadow: '0 0 0 1px rgba(0, 255, 65, 0.35)',
    },
    '.Input--invalid': {
      borderColor: '#ff2a6d',
      boxShadow: '0 0 0 1px rgba(255, 42, 109, 0.25)',
    },
    '.Label': {
      color: '#9a9aa6',
      fontSize: '11.5px',
      fontWeight: '500',
      letterSpacing: '0.01em',
      marginBottom: '4px',
    },
    '.AccordionItem': {
      backgroundColor: '#121215',
      border: '1px solid #232329',
      color: '#f4f4f6',
      boxShadow: 'none',
    },
    '.AccordionItem--selected': {
      backgroundColor: '#0c0c0e',
      border: '1px solid #232329',
      color: '#f4f4f6',
      boxShadow: 'none',
    },
    '.Tab': {
      backgroundColor: '#121215',
      border: '1px solid #232329',
      color: '#b4b4c0',
      boxShadow: 'none',
    },
    '.Tab--selected': {
      backgroundColor: '#16161b',
      border: '1px solid #34343e',
      color: '#f4f4f6',
      boxShadow: 'none',
    },
    '.CheckboxInput': {
      backgroundColor: '#121215',
      borderColor: '#34343e',
    },
    '.CheckboxInput--checked': {
      backgroundColor: '#00ff41',
      borderColor: '#00ff41',
    },
    '.Error': {
      color: '#ff2a6d',
      fontSize: '11.5px',
    },
  },
};

interface CurrencyToggleProps {
  value: CheckoutCurrency;
  disabled?: boolean;
  onChange: (next: CheckoutCurrency) => void;
}

const CurrencyToggle: React.FC<CurrencyToggleProps> = ({ value, disabled, onChange }) => (
  <div className="co-currency-toggle" role="group" aria-label="Checkout currency">
    <button
      type="button"
      className={cn('co-currency-btn', value === 'eur' && 'is-active')}
      aria-pressed={value === 'eur'}
      disabled={disabled}
      onClick={() => {
        if (value !== 'eur') onChange('eur');
      }}
    >
      € EUR
    </button>
    <button
      type="button"
      className={cn('co-currency-btn', value === 'usd' && 'is-active')}
      aria-pressed={value === 'usd'}
      disabled={disabled}
      onClick={() => {
        if (value !== 'usd') onChange('usd');
      }}
    >
      $ USD
    </button>
  </div>
);

export interface PayProps {
  purpose: 'topup' | 'license';
  owner: string;
  packs?: readonly CheckoutPack[];
  packId?: string;
  onSelectPack?: (packId: string) => void;
  currency?: CheckoutCurrency;
  eurUnitCents?: number | null;
  pricing?: CheckoutPricing;
  onSelectCurrency?: (currency: CheckoutCurrency) => void;
  songId?: string;
  itemLabel: string;
  itemValue?: string;
  fallbackUsd: number;
  notice?: string;
  cancelLabel?: string;
  active?: boolean;
  onSettled?: (status: CheckoutSessionStatus) => Promise<void> | void;
  onFulfilled: (status: CheckoutSessionStatus) => Promise<void> | void;
  onCancel: () => void;
  onSwitchCrypto?: () => void;
}

export const Pay: React.FC<PayProps> = ({
  purpose,
  owner,
  packs = [],
  packId,
  onSelectPack,
  currency,
  eurUnitCents,
  pricing,
  onSelectCurrency,
  songId,
  itemLabel,
  fallbackUsd,
  notice,
  active = true,
}) => {
  const [warmSession, setWarmSession] = useState<CreatedCheckoutSession | null>(null);
  const [redirecting, setRedirecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inflightRef = useRef<Promise<CreatedCheckoutSession> | null>(null);
  const inflightKeyRef = useRef<string>('');

  const activePack = useMemo(
    () => packs.find((p) => p.id === packId) ?? packs[0],
    [packs, packId],
  );
  const selectedPackId = activePack?.id ?? packId ?? 'usd-25';
  const activeCurrency: CheckoutCurrency =
    currency ?? (warmSession?.currency === 'eur' ? 'eur' : eurUnitCents ? 'eur' : 'usd');
  const canToggleCurrency = Boolean(eurUnitCents && eurUnitCents > 0 && onSelectCurrency);

  const selectionKey =
    purpose === 'topup'
      ? `topup:${owner.toLowerCase()}:${selectedPackId}:${currency ?? 'auto'}`
      : `license:${owner.toLowerCase()}:${songId ?? ''}:${currency ?? 'auto'}`;

  // Silently pre-warm the hosted Managed Payments checkoutUrl for the selected pack/currency
  useEffect(() => {
    if (!active || !owner) return;
    if (purpose === 'license' && !songId) return;

    let cancelled = false;
    setError(null);

    const req =
      purpose === 'topup'
        ? getOrCreateTopupSession(owner, selectedPackId, {
            ...(currency ? { currency } : {}),
          })
        : createCheckoutSession({
            purpose: 'license',
            songId: songId!,
            ...(currency ? { currency } : {}),
          });

    inflightKeyRef.current = selectionKey;
    inflightRef.current = req;

    void req
      .then((created) => {
        if (!cancelled && inflightKeyRef.current === selectionKey) {
          setWarmSession(created);
        }
      })
      .catch(() => {
        if (!cancelled && inflightKeyRef.current === selectionKey) {
          setWarmSession(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [active, owner, purpose, selectedPackId, songId, currency, selectionKey]);

  const displaySubtotal = useMemo(() => {
    if (purpose === 'topup' && activePack) {
      return formatPackPrice(activePack, activeCurrency, eurUnitCents);
    }
    const usdCents = Math.round(fallbackUsd * 100);
    if (activeCurrency === 'eur' && eurUnitCents && eurUnitCents > 0) {
      return formatMinorUnits(Math.round((usdCents * eurUnitCents) / 100), 'eur');
    }
    return formatMinorUnits(usdCents, 'usd');
  }, [purpose, activePack, activeCurrency, eurUnitCents, fallbackUsd]);

  const handleContinue = useCallback(async () => {
    if (redirecting || !owner) return;
    if (purpose === 'license' && !songId) return;

    setError(null);
    setRedirecting(true);

    try {
      let target: CreatedCheckoutSession | null =
        warmSession &&
        warmSession.checkoutUrl &&
        (purpose === 'license'
          ? warmSession.songId === songId
          : warmSession.packId === selectedPackId) &&
        (!currency || warmSession.currency === currency)
          ? warmSession
          : null;

      if (!target && inflightRef.current && inflightKeyRef.current === selectionKey) {
        try {
          target = await inflightRef.current;
        } catch {
          target = null;
        }
      }

      if (!target || !target.checkoutUrl) {
        target =
          purpose === 'topup'
            ? await getOrCreateTopupSession(owner, selectedPackId, {
                ...(currency ? { currency } : {}),
                forceNew: true,
              })
            : await createCheckoutSession({
                purpose: 'license',
                songId: songId!,
                ...(currency ? { currency } : {}),
              });
      }

      if (!target.checkoutUrl) {
        throw new Error('Could not open checkout. Please try again.');
      }

      if (purpose === 'topup') {
        invalidateWarmTopupSession(owner);
      }

      window.location.assign(target.checkoutUrl);
    } catch (err) {
      setRedirecting(false);
      setError(formatActionablePaymentError(err, 'Unable to open checkout. Please try again.'));
    }
  }, [
    redirecting,
    owner,
    purpose,
    songId,
    warmSession,
    selectedPackId,
    currency,
    selectionKey,
  ]);

  const summaryNote =
    purpose === 'license'
      ? (notice ?? '80% to the creator · 20% to Rawchunks')
      : activeCurrency === 'eur'
        ? 'Native EUR · Credits never expire'
        : '100 CR = $1.00 · Credits never expire';

  const trustLine =
    purpose === 'license'
      ? 'Apple Pay · Google Pay · Link · Card · Instant stem access'
      : 'Apple Pay · Google Pay · Link · Card · Instant credit delivery';

  return (
    <div className="card-flow co-step1-flow">
      {purpose === 'topup' && packs.length > 0 ? (
        <div className="co-pack-section">
          <div className="co-section-head">
            <span className="co-section-label">SELECT PACK</span>
            {canToggleCurrency && onSelectCurrency && (
              <CurrencyToggle
                value={activeCurrency}
                disabled={redirecting}
                onChange={(next) => {
                  setWarmSession(null);
                  setError(null);
                  onSelectCurrency(next);
                }}
              />
            )}
          </div>

          <div data-guide="funding.card-amount" className="co-pack-list">
            {packs.map((pack) => {
              const selected = activePack?.id === pack.id;
              const priceText = formatPackPrice(pack, activeCurrency, eurUnitCents);
              const utilityText = formatPackUtility(pack, pricing);
              return (
                <button
                  type="button"
                  key={pack.id}
                  className={cn('co-pack-card', selected && 'is-active')}
                  aria-pressed={selected}
                  disabled={redirecting}
                  onClick={() => {
                    if (!selected) {
                      setWarmSession(null);
                      setError(null);
                      onSelectPack?.(pack.id);
                    }
                  }}
                >
                  <span className="co-pack-row">
                    <span className="co-pack-title-group">
                      <span className="co-pack-credits">
                        {formatCredits(pack.amountAtomics)} CR
                      </span>
                      {pack.popular && <span className="co-popular-tag">POPULAR</span>}
                    </span>
                    <span className="co-pack-price">{priceText}</span>
                  </span>
                  {utilityText && <span className="co-pack-utility">{utilityText}</span>}
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="co-pack-section">
          <div className="co-section-head">
            <span className="co-section-label">REMIX LICENSE</span>
            {canToggleCurrency && onSelectCurrency && (
              <CurrencyToggle
                value={activeCurrency}
                disabled={redirecting}
                onChange={(next) => {
                  setWarmSession(null);
                  setError(null);
                  onSelectCurrency(next);
                }}
              />
            )}
          </div>
          <div className="co-license-card">
            <span className="co-pack-row">
              <span className="co-pack-credits co-license-title">{itemLabel}</span>
              <span className="co-pack-price">{displaySubtotal}</span>
            </span>
            <span className="co-pack-utility">Non-exclusive stems &amp; remix rights</span>
          </div>
        </div>
      )}

      <div className="co-total-block">
        <div className="co-total-row">
          <span className="co-total-label">Subtotal</span>
          <span className="co-total-val">{displaySubtotal}</span>
        </div>
        <div className="co-summary-meta">
          <span className="co-fx-note">
            <span className="co-fx-dot" aria-hidden="true" />
            <span>{summaryNote}</span>
          </span>
          <span className="co-tax-hint">+ local tax at checkout</span>
        </div>
      </div>

      {error && (
        <div className="co-error-alert" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      <button
        type="button"
        className="co-primary-pay-btn"
        disabled={redirecting}
        onClick={() => void handleContinue()}
      >
        {redirecting ? (
          <>
            <Loader2 size={14} className="spin-icon" aria-hidden="true" />
            <span>OPENING CHECKOUT…</span>
          </>
        ) : (
          <span>{`CONTINUE TO CHECKOUT  ·  ${displaySubtotal}  →`}</span>
        )}
      </button>

      <div className="co-trust-bar">{trustLine}</div>
    </div>
  );
};
