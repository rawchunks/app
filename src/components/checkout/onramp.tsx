import React, { useEffect, useRef, useState } from 'react';
import { Bridge, sendAndConfirmTransaction, type PreparedTransaction } from 'thirdweb';
import { useActiveAccount } from 'thirdweb/react';
import type { Account } from 'thirdweb/wallets';
import { thirdwebClient } from '@/lib/chain/client';
import { CheckoutChrome, sanitizeCheckoutError } from './chrome';

type Provider = 'stripe' | 'coinbase' | 'transak' | 'rampnow';

const PROVIDERS: readonly Provider[] = ['stripe', 'coinbase', 'transak', 'rampnow'];

export type Order = {
  operationId: string;
  chainId: number;
  tokenAddress: string;
  receiverAddress: string;
  amountAtomics: string;
  network: string;
};

export type Confirmation = {
  operationId: string;
  onrampId: string;
  transactionHash?: string;
  chainId?: number;
};

type Quote = { provider: Provider; currencyAmount: number };

async function pollOnramp(id: string, popup: Window | null, active: () => boolean) {
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    if (!active()) throw new Error('Checkout cancelled');
    const status = await Bridge.Onramp.status({ id, client: thirdwebClient });
    if (status.status === 'COMPLETED') {
      popup?.close();
      const last = status.transactions.at(-1);
      return { transactionHash: last?.transactionHash, chainId: last?.chainId };
    }
    if (status.status === 'FAILED') {
      popup?.close();
      throw new Error('Card payment failed. Please try another card.');
    }
    if (popup && popup.closed && status.status === 'CREATED') {
      throw new Error('Card checkout window was closed before completion.');
    }
  }
  popup?.close();
  throw new Error('Card checkout timed out. Refresh to check status.');
}

async function executeBridgeSteps(
  steps: Array<{ transactions: PreparedTransaction[] }>,
  account: Account | undefined,
  active: () => boolean,
) {
  let finalTx: { transactionHash?: string; chainId?: number } = {};
  if (!steps.length) return finalTx;
  if (!account) throw new Error('Connect your account to finalize card settlement.');
  for (const step of steps) {
    for (const transaction of step.transactions) {
      if (!active()) throw new Error('Checkout cancelled');
      const receipt = await sendAndConfirmTransaction({ transaction, account });
      const chainId = transaction.chain.id;
      finalTx = { transactionHash: receipt.transactionHash, chainId };
      const deadline = Date.now() + 5 * 60 * 1000;
      while (Date.now() < deadline) {
        if (!active()) throw new Error('Checkout cancelled');
        const bridgeStatus = await Bridge.status({
          chainId,
          transactionHash: receipt.transactionHash,
          client: thirdwebClient,
        });
        if (bridgeStatus.status === 'COMPLETED') {
          const destTx = bridgeStatus.transactions.at(-1);
          if (destTx) finalTx = { transactionHash: destTx.transactionHash, chainId: destTx.chainId };
          break;
        }
        if (bridgeStatus.status === 'FAILED') {
          throw new Error('Card settlement failed.');
        }
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
    }
  }
  return finalTx;
}

export interface ThirdwebCardProps {
  amountAtomics: bigint;
  receiverAddress: string | null;
  chainId?: number;
  tokenAddress?: `0x${string}`;
  createOrder: () => Promise<Order>;
  onComplete: (confirmation: Confirmation) => Promise<void>;
  onError: (message: string | null) => void;
  onCancel: () => void;
  cancelLabel?: string;
  submitLabel: string;
  submitVariant?: 'primary' | 'accent';
  disabled?: boolean;
  error: string | null;
  notice?: string;
}

export const ThirdwebCard: React.FC<ThirdwebCardProps> = ({
  amountAtomics,
  receiverAddress,
  chainId,
  tokenAddress,
  createOrder,
  onComplete,
  onError,
  onCancel,
  cancelLabel = 'CANCEL',
  submitLabel,
  submitVariant = 'primary',
  disabled = false,
  error,
  notice = '1 Credit = $0.01 USD.',
}) => {
  const account = useActiveAccount();
  const [bestQuote, setBestQuote] = useState<Quote | null>(null);
  const [loadingQuotes, setLoadingQuotes] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hasValidQuoteParams = Boolean(
    chainId &&
      tokenAddress &&
      receiverAddress &&
      /^0x[a-fA-F0-9]{40}$/.test(receiverAddress) &&
      amountAtomics > 0n,
  );

  useEffect(() => {
    if (!hasValidQuoteParams || !chainId || !tokenAddress || !receiverAddress) {
      setBestQuote(null);
      setLoadingQuotes(false);
      return;
    }
    let cancelled = false;
    setLoadingQuotes(true);
    void Promise.allSettled(
      PROVIDERS.map(async (provider) => {
        const prepared = await Bridge.Onramp.prepare({
          client: thirdwebClient,
          onramp: provider,
          chainId,
          tokenAddress,
          receiver: receiverAddress as `0x${string}`,
          amount: amountAtomics,
          currency: 'USD',
        });
        const amount = Number(prepared.currencyAmount);
        return { provider, currencyAmount: Number.isFinite(amount) ? amount : 0 };
      }),
    ).then((results) => {
      if (cancelled) return;
      const available = results
        .filter((r): r is PromiseFulfilledResult<Quote> => r.status === 'fulfilled')
        .map((r) => r.value);
      const priced = available
        .filter((q) => q.currencyAmount > 0)
        .sort((a, b) => a.currencyAmount - b.currencyAmount);
      setBestQuote(priced[0] ?? available[0] ?? null);
      setLoadingQuotes(false);
    });
    return () => {
      cancelled = true;
    };
  }, [amountAtomics, chainId, receiverAddress, tokenAddress, hasValidQuoteParams]);

  const handleSubmit = async () => {
    if (submittingRef.current || disabled || !bestQuote) return;
    submittingRef.current = true;
    setSubmitting(true);
    setCheckoutUrl(null);
    onError(null);
    const popup =
      typeof window !== 'undefined'
        ? window.open('about:blank', 'card_checkout', 'width=480,height=720')
        : null;
    try {
      const order = await createOrder();
      const prepared = await Bridge.Onramp.prepare({
        client: thirdwebClient,
        onramp: bestQuote.provider,
        chainId: order.chainId,
        tokenAddress: order.tokenAddress as `0x${string}`,
        receiver: order.receiverAddress as `0x${string}`,
        amount: BigInt(order.amountAtomics),
        currency: 'USD',
        purchaseData: { operationId: order.operationId },
      });
      if (popup && !popup.closed) {
        popup.location.href = prepared.link;
      } else {
        setCheckoutUrl(prepared.link);
      }
      const onrampResult = await pollOnramp(prepared.id, popup, () => mountedRef.current);
      const bridgeResult = await executeBridgeSteps(
        prepared.steps ?? [],
        account,
        () => mountedRef.current,
      );
      await onComplete({
        operationId: order.operationId,
        onrampId: prepared.id,
        transactionHash: bridgeResult.transactionHash ?? onrampResult.transactionHash,
        chainId: bridgeResult.chainId ?? onrampResult.chainId ?? order.chainId,
      });
    } catch (cause) {
      popup?.close();
      onError(sanitizeCheckoutError(cause, 'Card checkout failed. Please try again.'));
    } finally {
      setCheckoutUrl(null);
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const unavailable = !loadingQuotes && !bestQuote;

  return (
    <CheckoutChrome
      notice={notice}
      error={error}
      secondaryError={unavailable ? 'Card checkout is unavailable for this amount right now.' : null}
      cancelLabel={cancelLabel}
      submitLabel={submitLabel}
      submitVariant={submitVariant}
      submitting={submitting}
      cancelDisabled={submitting || disabled}
      submitDisabled={submitting || disabled || loadingQuotes || unavailable}
      onCancel={onCancel}
      onSubmit={() => void handleSubmit()}
    >
      <div className="connector-card-form" data-ready={!loadingQuotes || undefined}>
        {loadingQuotes ? (
          <div className="connector-card-status" role="status">
            LOADING CARD CHECKOUT...
          </div>
        ) : submitting ? (
          <div className="connector-card-status" role="status">
            {checkoutUrl ? (
              <a href={checkoutUrl} target="_blank" rel="noreferrer" className="underline">
                OPEN CARD CHECKOUT
              </a>
            ) : (
              'CONFIRMING CARD PAYMENT...'
            )}
          </div>
        ) : bestQuote && bestQuote.currencyAmount > 0 ? (
          <div className="session-balance-strip">
            <span className="session-balance-chain">ESTIMATED TOTAL</span>
            <span className="session-balance-val">
              ~${bestQuote.currencyAmount.toFixed(2)} USD
            </span>
          </div>
        ) : null}
      </div>
    </CheckoutChrome>
  );
};
