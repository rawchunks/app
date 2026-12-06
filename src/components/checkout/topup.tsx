import React, { useEffect, useRef, useState } from 'react';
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
import { write as writeStorage } from '@/lib/storage/quota';
import { cn } from '@/lib/utils';
import { CardRail, useOrder, type Order } from './rail';

interface TopupOrder {
  operationId: string;
  orderId: string;
  tokenAddress?: string;
  rpcUrl?: string;
  network?: NetworkId;
  walletAddress?: string;
  priorBalance?: bigint;
}

function isSupportedCardNetwork(network: NetworkId | null): boolean {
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
  onAuthRedirect?: () => void;
}

export const CardCheckout: React.FC<CardCheckoutProps> = ({
  intent: effectiveIntent = { kind: 'balance' },
  version = 0,
  cancelLabel = 'CANCEL',
  compact = false,
  onComplete,
  onCancel,
  onAuthRedirect,
}) => {
  const { session, credits, creditOwner, createSession, refreshSession, completeCreditPurchase } =
    useSession();
  const { chains, selectedNetwork, getChainByNetworkId } = useChain();
  const { paymentNetwork, userAddress, readAddress, evmAddress, svmAddress } =
    useSelectedUserAddress();
  const packs = credits.packs;
  const [packId, setPackId] = useState(packs[0]?.id ?? '');
  const pack = packs.find((value) => value.id === packId) ?? packs[0];
  const [error, setError] = useState<string | null>(null);
  const [activating, setActivating] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const order = useOrder<TopupOrder>();

  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    return () => {
      controller.abort();
      abortRef.current = null;
    };
  }, []);

  const resolvedNetwork = (selectedNetwork || paymentNetwork || chains[0]?.network || null) as
    | NetworkId
    | null;
  const cardNetworkSupported = isSupportedCardNetwork(resolvedNetwork);
  const activeChain = resolvedNetwork
    ? (getChainByNetworkId(resolvedNetwork) ?? getChainByNetwork(resolvedNetwork))
    : undefined;
  const activeChainId =
    activeChain && isEvmNetwork(activeChain.network)
      ? evmChainId(activeChain.network)
      : undefined;
  const activeTokenAddress = activeChain?.assetAddress as `0x${string}` | undefined;
  const targetWallet =
    resolvedNetwork && isSolanaNetwork(resolvedNetwork)
      ? svmAddress ||
        (userAddress && !userAddress.startsWith('0x') ? userAddress : null) ||
        (readAddress && !readAddress.startsWith('0x') ? readAddress : null)
      : evmAddress ||
        (userAddress && userAddress.startsWith('0x') ? userAddress : null) ||
        (readAddress && readAddress.startsWith('0x') ? readAddress : null) ||
        creditOwner;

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
    order.reset();
    setError(null);
  }, [version, resolvedNetwork, order.reset]);

  const activateFundedSession = async (
    operationId: string,
    fallbackAtomics: string,
    opContext: Partial<TopupOrder>,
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
      await refreshSession().catch(() => {});
      onComplete();
      return;
    }

    setActivating(true);
    try {
      const priorBalance = opContext.priorBalance ?? 0n;
      const arrivedBalance = await waitUsdc({
        network: targetNet,
        owner: targetAddr,
        assetAddress: tokenAddr,
        rpcUrl,
        minAmount: priorBalance + deliveredWei,
        timeoutMs: 30_000,
        intervalMs: 1_500,
        signal: abortRef.current?.signal,
      }).catch(() => priorBalance);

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
        toast.success('Session funded and activated');
      }
    } catch {
      await refreshSession().catch(() => {});
      toast.info('USDC delivered to your wallet. Open Manage Session to activate.');
    } finally {
      if (!abortRef.current?.signal.aborted) setActivating(false);
    }
    onComplete();
  };

  return (
    <div className={cn('session-modal-content', compact && 'is-compact')}>
      {!compact && (
        <div className="session-info-strip">
          <CreditCard className="session-info-icon" size={16} />
          <div className="session-info-text">
            <span className="session-info-title">TOP UP WITH CARD</span>
            <span className="session-info-desc">
              Top up your account balance and activate your session automatically.
            </span>
          </div>
        </div>
      )}
      <div className="session-section">
        <div className="session-section-head">
          <span className="session-section-label">TOP-UP AMOUNT</span>
          {pack && <span className="session-section-val">{creditLabel(pack.amountAtomics)}</span>}
        </div>
        <div data-guide="funding.card-amount" className="session-pills-row">
          {packs.map((value) => (
            <button
              type="button"
              key={value.id}
              className={cn(
                'session-pill-btn session-pack-pill',
                pack?.id === value.id && 'active',
              )}
              disabled={Boolean(order.current) || activating}
              onClick={() => {
                if (pack?.id === value.id) return;
                setPackId(value.id);
                order.reset();
                setError(null);
              }}
            >
              <span className="session-pack-credits">{formatCredits(value.amountAtomics)} CR</span>
              <span className="session-pack-songs">${formatDollars(value.amountAtomics)}</span>
            </button>
          ))}
        </div>
      </div>
      {activating && (
        <div className="connector-card-status" role="status">
          ACTIVATING SESSION...
        </div>
      )}
      {!cardNetworkSupported ? (
        <>
          <div className="session-notice-strip" role="status">
            <ShieldCheck className="session-notice-icon" size={14} />
            <span>
              {isMainnet()
                ? 'Switch to Base to top up with Card.'
                : 'Switch to Base Sepolia or Solana Devnet to top up with Card.'}
            </span>
          </div>
          <div className="session-actions-footer">
            <div className="session-actions-btns">
              <Button variant="ghost" size="sm" onClick={onCancel}>
                {cancelLabel}
              </Button>
            </div>
          </div>
        </>
      ) : pack && creditOwner && targetWallet ? (
        <CardRail
          amountAtomics={BigInt(pack.amountAtomics)}
          receiverAddress={targetWallet}
          chainId={activeChainId}
          tokenAddress={activeTokenAddress}
          disabled={activating}
          notice="1 Credit = $0.01 USD. Your session activates automatically."
          createMainnetOrder={async () => {
            setError(null);
            const current = orderParamsRef.current;
            if (!current.creditOwner || !current.targetWallet) {
              throw new Error('Connect your account first');
            }
            if (!current.network) throw new Error('Payment network is unavailable');
            const priorBalance = current.tokenAddress
              ? await readUsdc({
                network: current.network,
                owner: current.targetWallet,
                assetAddress: current.tokenAddress,
                rpcUrl: current.rpcUrl,
              }).catch(() => 0n)
              : 0n;
            try {
              const result = await creditsApi<Order>(
                'thirdweb/create-order',
                {
                  packId: current.packId,
                  checkout: current.intent,
                  network: current.network,
                  walletAddress: current.targetWallet,
                },
                order.key,
              );
              order.set({
                operationId: result.operationId,
                orderId: result.operationId,
                tokenAddress: result.tokenAddress,
                rpcUrl: current.rpcUrl,
                network: result.network as NetworkId,
                walletAddress: current.targetWallet,
                priorBalance,
              });
              writeStorage(localStorage, purchaseCacheKey(current.creditOwner), result.operationId);
              return result;
            } catch (err) {
              order.reset();
              throw err;
            }
          }}
          onCompleteMainnet={async (confirmation) => {
            const currentOp = order.current ?? {
              operationId: confirmation.operationId,
              orderId: confirmation.operationId,
            };
            try {
              await creditsApi('thirdweb/confirm-order', confirmation);
              await activateFundedSession(confirmation.operationId, pack.amountAtomics, currentOp);
              order.reset();
            } catch (err) {
              order.reset();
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
            const priorBalance = current.tokenAddress
              ? await readUsdc({
                network: current.network,
                owner: current.targetWallet,
                assetAddress: current.tokenAddress,
                rpcUrl: current.rpcUrl,
              }).catch(() => 0n)
              : 0n;
            try {
              const result = await creditsApi<{ operationId: string; orderId: string }>(
                'paypal/create-order',
                {
                  packId: current.packId,
                  checkout: current.intent,
                  network: current.network,
                  walletAddress: current.targetWallet,
                },
                order.key,
              );
              order.set({
                operationId: result.operationId,
                orderId: result.orderId,
                tokenAddress: current.tokenAddress,
                rpcUrl: current.rpcUrl,
                network: current.network,
                walletAddress: current.targetWallet,
                priorBalance,
              });
              return result.orderId;
            } catch (err) {
              order.reset();
              throw err;
            }
          }}
          onApproveTestnet={async (data) => {
            if (!order.current || data.orderID !== order.current.orderId) {
              order.reset();
              throw new Error('Checkout order mismatch');
            }
            const currentOp = order.current;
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
              order.reset();
            } catch (err) {
              order.reset();
              throw err;
            }
          }}
          onError={(msg) => {
            if (msg && order.current) {
              order.reset();
            }
            setError(msg);
          }}
          onCancel={onCancel}
          cancelLabel={cancelLabel}
          submitLabel={`TOP UP $${Number(pack.usd)}`}
          error={error}
        />
      ) : (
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
              <Button variant="ghost" size="sm" onClick={onCancel}>
                {cancelLabel}
              </Button>
              <Button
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
      )}
    </div>
  );
};
