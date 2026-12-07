import React, { useEffect, useMemo, useState, type ReactNode } from 'react';
import { CircleDollarSign, CreditCard, RefreshCw, Sparkles, Zap } from 'lucide-react';
import { toast } from 'sonner';
import { NetworkGlyph } from '@/components/auth/network';
import { CardCheckout } from '@/components/checkout/topup';
import { useGuideOwner } from '@/components/guide/owners';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { useChain } from '@/contexts/network';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { useMultiChainBalance } from '@/hooks/use-multichain';
import { useSession, type FundingSource } from '@/hooks/use-session';
import { isPromoEligible } from '@/lib/credits';
import {
  credits as formatCredits,
  dollars as formatDollars,
  remaining as formatTimeRemaining,
} from '@/lib/format';
import { openGate, type Funding } from '@/lib/gate';
import { warmOnramp } from '@/lib/onramp';
import { resolveCardRail } from '@/lib/session';
import { cn } from '@/lib/utils';
import { SessionSetup } from './setup';
import { SessionStatus } from './status';

export interface FundingPanelProps {
  onDone: () => void;
  onCancel?: () => void;
  reason?: string | null;
  funding?: Funding | null;
  action?: 'studio' | 'stream' | null;
}

type FundingStep = 'overview' | 'card' | 'crypto';

export const FundingPanel: React.FC<FundingPanelProps> = ({
  onDone,
  onCancel,
  reason,
  funding,
  action,
}) => {
  const {
    session,
    credit,
    creditOwner,
    activeSource,
    setActiveSource,
    isCreating,
    error,
    createSession,
    refreshSession,
    refreshCredit,
    endSession,
    credits,
    creditsLoading,
    creditsError,
    creditsEnabled,
    refreshCredits,
    claimPromoCredits,
  } = useSession();
  const { evmAddress, svmAddress, readAddress, userAddress } = useSelectedUserAddress();
  const { chains, selectedNetwork, getChainByNetworkId } = useChain();
  const { data: balances, isLoading: balanceLoading } = useMultiChainBalance({
    evmAddress,
    svmAddress,
  });

  const handleCancel = onCancel ?? onDone;

  const initialStep: FundingStep =
    funding === 'card' ? 'card' : funding === 'usdc' ? 'crypto' : 'overview';
  const [step, setStep] = useState<FundingStep>(initialStep);
  const [claimingPromo, setClaimingPromo] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);

  useEffect(() => {
    if (funding === 'card') setStep('card');
    else if (funding === 'usdc') setStep('crypto');
    else if (funding === 'campaign') setStep('overview');
  }, [funding]);

  const cardRail = useMemo(
    () =>
      resolveCardRail({
        chains,
        evmAddress,
        svmAddress,
        userAddress,
        readAddress,
        creditOwner,
      }),
    [chains, creditOwner, evmAddress, readAddress, svmAddress, userAddress],
  );

  // #313: Pre-warm onramp API caches + prefetched Link intent on mount (Stripe SDK boots only on card intent)
  useEffect(() => {
    if (!cardRail) return;
    warmOnramp({
      userAddress: cardRail.address,
      network: cardRail.network,
      walletAddress: cardRail.address,
      prefetchIntent: true,
      sdk: funding === 'card',
    });
  }, [cardRail, funding]);

  const warmCardCheckout = () => {
    if (!cardRail) return;
    warmOnramp({
      userAddress: cardRail.address,
      network: cardRail.network,
      walletAddress: cardRail.address,
      prefetchIntent: true,
      sdk: true,
    });
  };

  const hasActiveCredit = Boolean(credit.active && BigInt(credit.budgetRemaining || '0') > 0n);
  const hasActiveSession = Boolean(session.active && BigInt(session.budgetRemaining || '0') > 0n);

  const displayAddress = userAddress ?? readAddress;
  const promo = credits.promo;
  const promoAmountAtomics = promo?.amountAtomics ?? '0';
  const promoEligible = isPromoEligible(promo, Boolean(displayAddress && creditsEnabled));
  const totalPromoAtomics = promo?.availableAtomics ?? '0';
  const hasAvailablePromo = BigInt(totalPromoAtomics) > 0n;

  const combinedAtomics =
    (hasActiveCredit ? BigInt(credit.budgetRemaining || '0') : 0n) +
    (hasActiveSession ? BigInt(session.budgetRemaining || '0') : 0n) +
    BigInt(totalPromoAtomics);

  const isPromoSelected = hasAvailablePromo && activeSource === 'promo';
  const isCreditSelected = hasActiveCredit && activeSource === 'credit';
  const isSessionSelected = hasActiveSession && activeSource === 'session';

  const activeNetwork = session.active && session.network ? session.network : selectedNetwork;
  const chainInfo = activeNetwork ? getChainByNetworkId(activeNetwork) : undefined;
  const assetSymbol = chainInfo?.asset ?? 'USDC';
  const currentBalance = selectedNetwork
    ? (balances?.find((b) => b.network === selectedNetwork)?.formatted ?? '0.00')
    : '0.00';

  useGuideOwner({
    id: 'funding-panel',
    scope: displayAddress ?? 'guest',
    handles: (guideStep) => ['F4', 'F5'].includes(guideStep.id),
    prepare: ({ step: guideStep }) =>
      hasActiveSession
        ? {
          target: guideStep.id === 'F5' ? 'funding.network-status' : 'funding.usdc-status',
          description:
            guideStep.id === 'F5'
              ? 'This session uses the network shown here.'
              : 'Check the remaining budget here. END SESSION closes this session.',
        }
        : {
          target: guideStep.id === 'F4' ? 'funding.budget' : 'funding.network-menu',
          focus: guideStep.id === 'F4' ? 'input' : '[aria-selected="true"]',
        },
  });

  const handleRefreshAll = async () => {
    setRefreshingAll(true);
    try {
      await Promise.allSettled([refreshCredits(), refreshCredit(), refreshSession()]);
    } finally {
      setRefreshingAll(false);
    }
  };

  const handleSelectSource = (source: FundingSource, label: string) => {
    setActiveSource(source);
    toast.success(`${label} active`);
  };

  const handleClaimPromo = async () => {
    const promoGateReason = promo
      ? `Sign in to claim ${formatCredits(promoAmountAtomics)} free Studio credits.`
      : 'Sign in to claim free Studio credits.';
    if (!displayAddress || !creditsEnabled) {
      handleCancel();
      void openGate({
        steps: ['login', 'terms', 'funding'],
        funding: 'campaign',
        reason: promoGateReason,
        force: true,
      });
      return;
    }
    setClaimingPromo(true);
    try {
      await claimPromoCredits();
      toast.success(
        promo ? `${formatCredits(promoAmountAtomics)} free credits claimed` : 'Free credits claimed',
      );
      if (action === 'stream') {
        toast.info('Free credits are for Studio only. Top up with Card or Crypto to stream.');
        return;
      }
      onDone();
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : 'Failed to claim credits';
      toast.error(msg);
      if (msg.toLowerCase().includes('verified email or social account')) {
        handleCancel();
        void openGate({
          steps: ['login', 'terms', 'funding'],
          funding: 'campaign',
          reason: promoGateReason,
          force: true,
        });
      }
    } finally {
      setClaimingPromo(false);
    }
  };

  const activeSources: Array<{
    id: FundingSource;
    label: string;
    scope: string | null;
    atomics: string;
    selected: boolean;
    icon: ReactNode;
  }> = [
    ...(hasAvailablePromo
      ? [
        {
          id: 'promo' as FundingSource,
          label: 'Welcome Credits',
          scope: 'Studio only',
          atomics: totalPromoAtomics,
          selected: isPromoSelected,
          icon: <Sparkles size={13} className="session-compartment-icon" />,
        },
      ]
      : []),
    ...(hasActiveCredit
      ? [
        {
          id: 'credit' as FundingSource,
          label: 'Credits',
          scope: 'Never expires',
          atomics: credit.budgetRemaining,
          selected: isCreditSelected,
          icon: <CreditCard size={13} className="session-compartment-icon" />,
        },
      ]
      : []),
    ...(hasActiveSession
      ? [
        {
          id: 'session' as FundingSource,
          label: chainInfo?.name ? `${chainInfo.name} Session` : 'Active Session',
          scope: session.expiresAt ? formatTimeRemaining(session.expiresAt) : null,
          atomics: session.budgetRemaining,
          selected: isSessionSelected,
          icon: (
            <NetworkGlyph
              network={session.network}
              name={chainInfo?.name}
              className="session-option-net-icon"
            />
          ),
        },
      ]
      : []),
  ];

  return (
    <div className="funding-panel">
      <div className="session-modal-content">
        {reason && (
          <div className="session-reason-banner" role="status">
            <Zap size={13} className="session-info-icon" />
            <span>{reason}</span>
          </div>
        )}

        {step === 'overview' && (
          <div className="credits-counter-hub" data-guide="funding.compartments">
            <div
              className="credits-counter-hero"
              data-guide={!promoEligible && !hasAvailablePromo ? 'funding.campaign' : undefined}
            >
              <div className="credits-counter-hero-main">
                <span className="session-hud-label">AVAILABLE CREDITS</span>
                <div className="session-hud-main-stat">
                  <span className="session-hud-number">
                    {formatCredits(combinedAtomics.toString())}
                  </span>
                  <span className="session-hud-unit">CR</span>
                  {combinedAtomics > 0n && (
                    <span className="session-hud-cap">
                      ${formatDollars(combinedAtomics.toString())}
                    </span>
                  )}
                </div>
              </div>
              <Tooltip title="Refresh balance" position="left">
                <button
                  type="button"
                  className="session-hud-refresh-btn"
                  onClick={() => void handleRefreshAll()}
                  disabled={refreshingAll}
                  aria-label="Refresh credits balance"
                >
                  <RefreshCw size={13} className={refreshingAll ? 'spin-icon' : undefined} />
                </button>
              </Tooltip>
            </div>

            {promoEligible && (
              <div
                className="credits-counter-promo-strip"
                data-guide="funding.campaign"
                tabIndex={-1}
                aria-label="Welcome Credits"
              >
                <div className="credits-counter-promo-copy">
                  <Sparkles size={15} className="session-compartment-icon" aria-hidden="true" />
                  <div className="credits-counter-promo-text">
                    <span className="credits-counter-promo-title">
                      {formatCredits(promoAmountAtomics)} FREE CREDITS
                    </span>
                    <span className="credits-counter-promo-sub">
                      For Studio generation &amp; editing
                    </span>
                  </div>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  className="btn-solid"
                  disabled={claimingPromo || creditsLoading}
                  onClick={() => void handleClaimPromo()}
                >
                  {claimingPromo
                    ? 'CLAIMING...'
                    : !displayAddress || !creditsEnabled
                      ? 'SIGN IN & CLAIM'
                      : `CLAIM ${formatCredits(promoAmountAtomics)} CR`}
                </Button>
              </div>
            )}

            {activeSources.length > 0 && (
              <div
                className="credits-counter-sources"
                role="group"
                aria-label="Active credit sources"
              >
                {activeSources.map((src) => (
                  <button
                    key={src.id}
                    type="button"
                    data-guide={src.id === 'promo' && !promoEligible ? 'funding.campaign' : undefined}
                    className={cn('credits-source-row', src.selected && 'is-active')}
                    aria-pressed={src.selected}
                    onClick={() => {
                      if (!src.selected) handleSelectSource(src.id, src.label);
                    }}
                  >
                    <span className="credits-source-lead">
                      {src.icon}
                      <span className="credits-source-name">{src.label}</span>
                      {src.scope && <span className="credits-source-scope">{src.scope}</span>}
                    </span>
                    <span className="credits-source-meta">
                      <span className="credits-source-amount">{formatCredits(src.atomics)} CR</span>
                      {src.selected ? (
                        <span className="session-compartment-active-pill">
                          <span className="session-active-indicator" />
                          ACTIVE
                        </span>
                      ) : (
                        <span className="session-compartment-status-muted">USE</span>
                      )}
                    </span>
                  </button>
                ))}
              </div>
            )}

            <div className="credits-counter-actions">
              <Button
                variant="primary"
                size="md"
                className="btn-solid credits-cta-btn"
                onMouseEnter={warmCardCheckout}
                onFocus={warmCardCheckout}
                onClick={() => setStep('card')}
              >
                <CreditCard size={14} />
                <span>Top up with Card</span>
              </Button>
              <Button
                variant="primary"
                size="md"
                className="credits-cta-btn"
                onClick={() => setStep('crypto')}
              >
                <CircleDollarSign size={14} />
                <span>{session.active ? 'Manage Session' : 'Top up with Crypto'}</span>
                {chains.length > 0 && (
                  <span className="session-tab-icons" aria-hidden="true">
                    {chains.slice(0, 3).map((chain) => (
                      <NetworkGlyph
                        key={chain.network}
                        network={chain.network}
                        name={chain.name}
                        className="session-option-net-icon"
                      />
                    ))}
                  </span>
                )}
              </Button>
            </div>

            {creditsError && (
              <div className="alert alert-error" role="alert">
                <span>{creditsError}</span>
              </div>
            )}
          </div>
        )}

        {step === 'card' && (
          <div className="session-tab-panel">
            <CardCheckout
              compact
              intent={{ kind: 'balance' }}
              cancelLabel="← CREDITS"
              onComplete={onDone}
              onCancel={() => setStep('overview')}
              onSwitchCrypto={() => setStep('crypto')}
              onAuthRedirect={handleCancel}
            />
          </div>
        )}

        {step === 'crypto' &&
          (session.active ? (
            <SessionStatus
              session={session}
              chainName={chainInfo?.name}
              onRefresh={refreshSession}
              onEnd={endSession}
              onBack={() => setStep('overview')}
            />
          ) : (
            <SessionSetup
              displayAddress={displayAddress}
              assetSymbol={assetSymbol}
              currentBalance={currentBalance}
              balanceLoading={balanceLoading}
              isCreating={isCreating}
              error={error}
              onStart={createSession}
              onDone={onDone}
              onCancel={handleCancel}
              onBack={() => setStep('overview')}
            />
          ))}
      </div>
    </div>
  );
};
