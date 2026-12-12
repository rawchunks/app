import React, { useState } from 'react';
import { CreditCard, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import type { NetworkId } from '@compose-market/sdk/chains';
import { Button } from '@/components/ui/button';
import { useChain } from '@/contexts/network';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { useSession } from '@/hooks/use-session';
import { getChainByNetwork, isMainnet } from '@/lib/chain/registry';
import { creditLabel, type CheckoutIntent } from '@/lib/credits';
import { credits as formatCredits, dollars as formatDollars } from '@/lib/format';
import { openGate } from '@/lib/gate';
import { stripeNetwork } from '@/lib/onramp';
import { resolveCardRail } from '@/lib/session';
import { cn } from '@/lib/utils';
import { Card, type Step } from './card';

const HIDE_PACKS_STEPS = new Set<Step>([
  'register',
  'kyc',
  'documents',
  'verifying',
  'processing',
  'unsupported',
]);

export interface CardCheckoutProps {
  intent?: CheckoutIntent;
  version?: number;
  cancelLabel?: string;
  compact?: boolean;
  onComplete: () => void;
  onCancel: () => void;
  onSwitchCrypto?: () => void;
  onAuthRedirect?: () => void;
}

export const CardCheckout: React.FC<CardCheckoutProps> = ({
  cancelLabel = 'CANCEL',
  compact = false,
  onComplete,
  onCancel,
  onSwitchCrypto,
  onAuthRedirect,
}) => {
  const {
    credits,
    creditOwner,
    applyFundedCredit,
    refreshCredits,
  } = useSession();
  const { chains, getChainByNetworkId } = useChain();
  const { userAddress, readAddress, evmAddress, svmAddress } =
    useSelectedUserAddress();
  const packs = credits.packs;
  const [packId, setPackId] = useState(packs[0]?.id ?? '');
  const pack = packs.find((value) => value.id === packId) ?? packs[0];
  const [cardStep, setCardStep] = useState<Step>('email');

  const stripeRail = resolveCardRail({
    chains,
    evmAddress,
    svmAddress,
    userAddress,
    readAddress,
    creditOwner,
  });

  const resolvedNetwork = stripeRail?.network ?? null;
  const cardNetworkSupported = Boolean(resolvedNetwork && stripeNetwork(resolvedNetwork));

  const activeChain = resolvedNetwork
    ? (getChainByNetworkId(resolvedNetwork) ?? getChainByNetwork(resolvedNetwork))
    : undefined;
  const targetWallet = stripeRail?.address ?? null;

  const showPacks = !HIDE_PACKS_STEPS.has(cardStep);

  return (
    <div className={compact ? 'card-topup-wrap' : 'session-modal-content'}>
      {!compact && (
        <div className="session-info-strip">
          <CreditCard className="session-info-icon" size={16} />
          <div className="session-info-text">
            <span className="session-info-title">TOP UP WITH CARD</span>
            <span className="session-info-desc">
              Top up your credit balance with card, Apple Pay, or Google Pay.
            </span>
          </div>
        </div>
      )}
      {showPacks && (
        <div className="session-section">
          <div className="session-section-head">
            <span className="session-section-label">SELECT PACK</span>
            {pack && <span className="session-section-val">{creditLabel(pack.amountAtomics)}</span>}
          </div>
          <div data-guide="funding.card-amount" className="session-pills-row card-pack-grid">
            {packs.map((value) => (
              <button
                type="button"
                key={value.id}
                className={cn(
                  'session-pill-btn session-pack-pill',
                  pack?.id === value.id && 'active',
                )}
                onClick={() => {
                  if (pack?.id === value.id) return;
                  setPackId(value.id);
                }}
              >
                <span className="session-pack-credits">{formatCredits(value.amountAtomics)} CR</span>
                <span className="session-pack-songs">${formatDollars(value.amountAtomics)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      {!targetWallet || !creditOwner ? (
        <>
          <div className="session-notice-strip">
            <ShieldCheck className="session-notice-icon" size={14} />
            <span>Sign in to top up with Card.</span>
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
                  void openGate({ steps: ['login', 'terms', 'funding'], funding: 'card', force: true });
                }}
              >
                {pack ? `LOGIN TO TOP UP $${Number(pack.usd)}` : 'LOGIN TO TOP UP'}
              </Button>
            </div>
          </div>
        </>
      ) : !cardNetworkSupported || !resolvedNetwork ? (
        <>
          <div className="session-notice-strip" role="status">
            <ShieldCheck className="session-notice-icon" size={14} />
            <span>
              {isMainnet()
                ? 'Switch to a supported mainnet network to top up with Card.'
                : 'Switch to a supported testnet network to top up with Card.'}
            </span>
          </div>
          <div className="session-actions-footer">
            <div className="session-actions-btns">
              <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
                {cancelLabel}
              </Button>
            </div>
          </div>
        </>
      ) : pack ? (
        <Card
          purpose="topup"
          network={resolvedNetwork}
          walletAddress={targetWallet}
          destinationAmount={Number(pack.usd).toFixed(2)}
          destinationAtomics={pack.amountAtomics}
          asset={activeChain?.asset}
          decimals={activeChain?.decimals}
          rpcUrl={activeChain?.rpcUrl}
          assetAddress={activeChain?.assetAddress}
          cancelLabel={cancelLabel}
          notice="1 Credit = $0.01 USD · Credits never expire."
          onStepChange={setCardStep}
          onSwitchCrypto={onSwitchCrypto}
          onFunded={async (fundedSession, fundedCredit) => {
            applyFundedCredit(
              {
                address: fundedSession.walletAddress,
                network: fundedSession.network as NetworkId,
              },
              fundedCredit,
            );
            try {
              await refreshCredits();
            } catch (err) {
              console.warn('[topup] Credit refresh failed after card funding:', err);
            }
            toast.success('Credits added to your balance');
            onComplete();
          }}
          onCancel={onCancel}
        />
      ) : null}
    </div>
  );
};
