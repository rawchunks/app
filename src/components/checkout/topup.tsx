import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { CreditCard, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import type { NetworkId } from '@compose-market/sdk/chains';
import { Button } from '@/components/ui/button';
import { useChain } from '@/contexts/network';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { useSession } from '@/hooks/use-session';
import { readUsdc, waitUsdc } from '@/lib/chain/balance';
import {
  evmChainId,
  getChainByNetwork,
  isEvmNetwork,
  isMainnet,
  isSolanaNetwork,
} from '@/lib/chain/registry';
import { creditLabel, creditsApi, purchaseCacheKey, type CheckoutIntent } from '@/lib/credits';
import { credits as formatCredits, dollars as formatDollars } from '@/lib/format';
import { openGate } from '@/lib/gate';
import { getCardProvider, stripeNetwork } from '@/lib/onramp';
import { resolveCardRail } from '@/lib/session';
import { write as writeStorage } from '@/lib/storage/quota';
import { cn } from '@/lib/utils';
import { Card, type Step } from './card';
import type { Order } from './rail';

const LazyCardRail = lazy(() => import('./rail').then((m) => ({ default: m.CardRail })));

const HIDE_PACKS_STEPS = new Set<Step>([
  'register',
  'kyc',
  'documents',
  'verifying',
  'processing',
  'unsupported',
]);

interface Topup {
  operationId: string;
  orderId: string;
  tokenAddress?: string;
  rpcUrl?: string;
  network?: NetworkId;
  walletAddress?: string;
  priorBalance?: bigint;
}

function nextRequestKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function hasHexPrefix(value: string): boolean {
  return value.length >= 2 && value[0] === '0' && (value[1] === 'x' || value[1] === 'X');
}

function isSupportedPaypalNetwork(network: NetworkId | null): boolean {
  if (!network) return false;
  if (isMainnet()) return network === 'eip155:8453';
  return network === 'eip155:84532' || network === 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
}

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
  intent: effectiveIntent = { kind: 'balance' },
  version = 0,
  cancelLabel = 'CANCEL',
  compact = false,
  onComplete,
  onCancel,
  onSwitchCrypto,
  onAuthRedirect,
}) => {
  const {
    session,
    credits,
    creditOwner,
    createSession,
    applyFundedCredit,
    refreshSession,
    refreshCredits,
    completeCreditPurchase,
  } = useSession();
  const { chains, selectedNetwork, getChainByNetworkId } = useChain();
  const { paymentNetwork, userAddress, readAddress, evmAddress, svmAddress } =
    useSelectedUserAddress();
  const packs = credits.packs;
  const [packId, setPackId] = useState(packs[0]?.id ?? '');
  const pack = packs.find((value) => value.id === packId) ?? packs[0];
  const [cardStep, setCardStep] = useState<Step>('email');
  const [error, setError] = useState<string | null>(null);
  const [activating, setActivating] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const operationRef = useRef<Topup | null>(null);
  const requestKeyRef = useRef<string>(nextRequestKey());

  const resetOrder = useCallback(() => {
    operationRef.current = null;
    requestKeyRef.current = nextRequestKey();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    return () => {
      controller.abort();
      abortRef.current = null;
    };
  }, []);

  const usePaypalRail = getCardProvider() === 'paypal';
  const stripeRail = resolveCardRail({
    chains,
    evmAddress,
    svmAddress,
    userAddress,
    readAddress,
    creditOwner,
  });

  const paypalNetwork = (selectedNetwork || paymentNetwork || chains[0]?.network || null) as
    | NetworkId
    | null;
  const resolvedNetwork = usePaypalRail ? paypalNetwork : (stripeRail?.network ?? null);
  const cardNetworkSupported = usePaypalRail
    ? isSupportedPaypalNetwork(resolvedNetwork)
    : Boolean(resolvedNetwork && stripeNetwork(resolvedNetwork));

  const activeChain = resolvedNetwork
    ? (getChainByNetworkId(resolvedNetwork) ?? getChainByNetwork(resolvedNetwork))
    : undefined;
  const activeChainId =
    activeChain && isEvmNetwork(activeChain.network)
      ? evmChainId(activeChain.network)
      : undefined;
  const activeTokenAddress = activeChain?.assetAddress as `0x${string}` | undefined;
  const targetWallet = usePaypalRail
    ? resolvedNetwork && isSolanaNetwork(resolvedNetwork)
      ? svmAddress ||
        (userAddress && !hasHexPrefix(userAddress) ? userAddress : null) ||
        (readAddress && !hasHexPrefix(readAddress) ? readAddress : null)
      : evmAddress ||
        (userAddress && hasHexPrefix(userAddress) ? userAddress : null) ||
        (readAddress && hasHexPrefix(readAddress) ? readAddress : null) ||
        creditOwner
    : (stripeRail?.address ?? null);

  const orderParamsRef = useRef({
    packId: pack?.id ?? '',
    intent: effectiveIntent,
    creditOwner,
    network: resolvedNetwork,
    targetWallet,
    tokenAddress: activeChain?.assetAddress,
    rpcUrl: activeChain?.rpcUrl,
  });
  orderParamsRef.current = {
    packId: pack?.id ?? '',
    intent: effectiveIntent,
    creditOwner,
    network: resolvedNetwork,
    targetWallet,
    tokenAddress: activeChain?.assetAddress,
    rpcUrl: activeChain?.rpcUrl,
  };

  useEffect(() => {
    resetOrder();
    setError(null);
  }, [version, resolvedNetwork, resetOrder]);

  const activateFundedSession = async (
    operationId: string,
    fallbackAtomics: string,
    opContext: Partial<Topup>,
  ) => {
    const completed = await completeCreditPurchase(operationId);
    const deliveredWei = BigInt(completed.deliveredAtomics || fallbackAtomics);
    const targetNet = ((completed.network as NetworkId | undefined) ||
      opContext.network ||
      orderParamsRef.current.network) as NetworkId | null;
    const targetAddr =
      completed.walletAddress || opContext.walletAddress || orderParamsRef.current.targetWallet;
    const chainMeta = targetNet
      ? (getChainByNetworkId(targetNet) ?? getChainByNetwork(targetNet))
      : undefined;
    const tokenAddr =
      opContext.tokenAddress || chainMeta?.assetAddress || orderParamsRef.current.tokenAddress;
    const rpcUrl = opContext.rpcUrl || chainMeta?.rpcUrl || orderParamsRef.current.rpcUrl;

    if (!targetNet || !targetAddr || !tokenAddr) {
      try {
        await refreshSession();
      } catch (err) {
        console.warn('[topup] Session refresh failed:', err);
      }
      onComplete();
      return;
    }

    setActivating(true);
    try {
      const priorBalance = opContext.priorBalance ?? 0n;
      let arrivedBalance = priorBalance;
      try {
        arrivedBalance = await waitUsdc({
          network: targetNet,
          owner: targetAddr,
          assetAddress: tokenAddr,
          rpcUrl,
          minAmount: priorBalance + deliveredWei,
          timeoutMs: 30_000,
          intervalMs: 1_500,
          signal: abortRef.current?.signal,
        });
      } catch (waitErr) {
        console.warn('[topup] Balance poll timed out:', waitErr);
      }

      const existingRemaining =
        session.active && session.network === targetNet
          ? BigInt(session.budgetRemaining || '0')
          : 0n;
      const desiredBudget = existingRemaining + deliveredWei;
      const budgetToApprove =
        arrivedBalance > 0n
          ? arrivedBalance >= desiredBudget
            ? desiredBudget
            : arrivedBalance
          : desiredBudget;
      if (budgetToApprove > 0n) {
        await createSession(budgetToApprove.toString(), 24);
        toast.success('Credits funded and ready');
      }
    } catch {
      try {
        await refreshSession();
      } catch (err) {
        console.warn('[topup] Session refresh after fallback failed:', err);
      }
      toast.info('Funds delivered to your wallet.');
    } finally {
      if (!abortRef.current?.signal.aborted) setActivating(false);
    }
    onComplete();
  };

  const showPacks = usePaypalRail || !HIDE_PACKS_STEPS.has(cardStep);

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
                disabled={Boolean(operationRef.current) || activating}
                onClick={() => {
                  if (pack?.id === value.id) return;
                  setPackId(value.id);
                  resetOrder();
                  setError(null);
                }}
              >
                <span className="session-pack-credits">{formatCredits(value.amountAtomics)} CR</span>
                <span className="session-pack-songs">${formatDollars(value.amountAtomics)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      {activating && (
        <div className="connector-card-status" role="status">
          UPDATING CREDITS...
        </div>
      )}
      {!targetWallet || !creditOwner ? (
        <>
          {error ? (
            <div className="alert alert-error" role="alert">
              {error}
            </div>
          ) : (
            <div className="session-notice-strip">
              <ShieldCheck className="session-notice-icon" size={14} />
              <span>Sign in to top up with Card.</span>
            </div>
          )}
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
        usePaypalRail ? (
          <Suspense
            fallback={
              <div className="connector-card-status" role="status">
                LOADING CHECKOUT...
              </div>
            }
          >
            <LazyCardRail
              amountAtomics={BigInt(pack.amountAtomics)}
              receiverAddress={targetWallet}
              chainId={activeChainId}
              tokenAddress={activeTokenAddress}
              disabled={activating}
              notice="1 Credit = $0.01 USD · Credits never expire."
              createMainnetOrder={async () => {
                setError(null);
                const current = orderParamsRef.current;
                if (!current.creditOwner || !current.targetWallet) {
                  throw new Error('Connect your account first');
                }
                if (!current.network) throw new Error('Payment network is unavailable');
                let priorBalance = 0n;
                if (current.tokenAddress) {
                  try {
                    priorBalance = await readUsdc({
                      network: current.network,
                      owner: current.targetWallet,
                      assetAddress: current.tokenAddress,
                      rpcUrl: current.rpcUrl,
                    });
                  } catch {
                    priorBalance = 0n;
                  }
                }
                try {
                  const result = await creditsApi<Order>(
                    'thirdweb/create-order',
                    {
                      packId: current.packId,
                      checkout: current.intent,
                      network: current.network,
                      walletAddress: current.targetWallet,
                    },
                    requestKeyRef.current,
                  );
                  operationRef.current = {
                    operationId: result.operationId,
                    orderId: result.operationId,
                    tokenAddress: result.tokenAddress,
                    rpcUrl: current.rpcUrl,
                    network: result.network as NetworkId,
                    walletAddress: current.targetWallet,
                    priorBalance,
                  };
                  writeStorage(localStorage, purchaseCacheKey(current.creditOwner), result.operationId);
                  return result;
                } catch (err) {
                  resetOrder();
                  throw err;
                }
              }}
              onCompleteMainnet={async (confirmation) => {
                const currentOp = operationRef.current ?? {
                  operationId: confirmation.operationId,
                  orderId: confirmation.operationId,
                };
                try {
                  await creditsApi('thirdweb/confirm-order', confirmation);
                  await activateFundedSession(confirmation.operationId, pack.amountAtomics, currentOp);
                  resetOrder();
                } catch (err) {
                  resetOrder();
                  throw err;
                }
              }}
              createTestnetOrder={async () => {
                setError(null);
                const current = orderParamsRef.current;
                if (!current.creditOwner || !current.targetWallet) {
                  throw new Error('Connect your account first');
                }
                if (!current.network) throw new Error('Select a payment network first');
                let priorBalance = 0n;
                if (current.tokenAddress) {
                  try {
                    priorBalance = await readUsdc({
                      network: current.network,
                      owner: current.targetWallet,
                      assetAddress: current.tokenAddress,
                      rpcUrl: current.rpcUrl,
                    });
                  } catch {
                    priorBalance = 0n;
                  }
                }
                try {
                  const result = await creditsApi<{ operationId: string; orderId: string }>(
                    'paypal/create-order',
                    {
                      packId: current.packId,
                      checkout: current.intent,
                      network: current.network,
                      walletAddress: current.targetWallet,
                    },
                    requestKeyRef.current,
                  );
                  operationRef.current = {
                    operationId: result.operationId,
                    orderId: result.orderId,
                    tokenAddress: current.tokenAddress,
                    rpcUrl: current.rpcUrl,
                    network: current.network,
                    walletAddress: current.targetWallet,
                    priorBalance,
                  };
                  return result.orderId;
                } catch (err) {
                  resetOrder();
                  throw err;
                }
              }}
              onApproveTestnet={async (data) => {
                if (!operationRef.current || data.orderID !== operationRef.current.orderId) {
                  resetOrder();
                  throw new Error('Checkout order mismatch');
                }
                const currentOp = operationRef.current;
                const currentOwner = orderParamsRef.current.creditOwner;
                if (currentOwner) {
                  writeStorage(localStorage, purchaseCacheKey(currentOwner), currentOp.operationId);
                }
                try {
                  await creditsApi('paypal/capture-order', {
                    operationId: currentOp.operationId,
                    orderId: currentOp.orderId,
                  });
                  await activateFundedSession(currentOp.operationId, pack.amountAtomics, currentOp);
                  resetOrder();
                } catch (err) {
                  resetOrder();
                  throw err;
                }
              }}
              onError={(msg) => {
                if (msg && operationRef.current) {
                  resetOrder();
                }
                setError(msg);
              }}
              onCancel={onCancel}
              cancelLabel={cancelLabel}
              submitLabel={`TOP UP $${Number(pack.usd)}`}
              error={error}
            />
          </Suspense>
        ) : (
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
        )
      ) : null}
    </div>
  );
};
