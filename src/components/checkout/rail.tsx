import React, { useCallback, useRef } from 'react';
import { isMainnet } from '@/lib/chain/registry';
import { ThirdwebCard, type Confirmation, type Order } from './onramp';
import { PayPalCardFields } from './paypal';

export type { Confirmation, Order };

function nextRequestKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export interface OrderRecord {
  operationId: string;
  orderId: string;
}

export function useOrder<T extends OrderRecord = OrderRecord>() {
  const operationRef = useRef<T | null>(null);
  const requestKeyRef = useRef<string>(nextRequestKey());

  const reset = useCallback(() => {
    operationRef.current = null;
    requestKeyRef.current = nextRequestKey();
  }, []);

  const set = useCallback((record: T) => {
    operationRef.current = record;
  }, []);

  return {
    operationRef,
    requestKeyRef,
    reset,
    set,
    get current() {
      return operationRef.current;
    },
    get key() {
      return requestKeyRef.current;
    },
  };
}

export interface CardRailProps {
  amountAtomics: bigint;
  receiverAddress: string | null;
  chainId?: number;
  tokenAddress?: `0x${string}`;
  createMainnetOrder: () => Promise<Order>;
  onCompleteMainnet: (confirmation: Confirmation) => Promise<void>;
  createTestnetOrder: () => Promise<string>;
  onApproveTestnet: (data: { orderID: string; liabilityShift?: string }) => Promise<void> | void;
  onError: (message: string | null) => void;
  onCancel: () => void;
  cancelLabel?: string;
  submitLabel: string;
  submitVariant?: 'primary' | 'accent';
  disabled?: boolean;
  error: string | null;
  notice?: string;
}

export const CardRail: React.FC<CardRailProps> = ({
  amountAtomics,
  receiverAddress,
  chainId,
  tokenAddress,
  createMainnetOrder,
  onCompleteMainnet,
  createTestnetOrder,
  onApproveTestnet,
  onError,
  onCancel,
  cancelLabel = 'CANCEL',
  submitLabel,
  submitVariant = 'primary',
  disabled = false,
  error,
  notice,
}) => {
  if (isMainnet()) {
    return (
      <ThirdwebCard
        amountAtomics={amountAtomics}
        receiverAddress={receiverAddress}
        chainId={chainId}
        tokenAddress={tokenAddress}
        createOrder={createMainnetOrder}
        onComplete={onCompleteMainnet}
        onError={onError}
        onCancel={onCancel}
        cancelLabel={cancelLabel}
        submitLabel={submitLabel}
        submitVariant={submitVariant}
        disabled={disabled}
        error={error}
        notice={notice}
      />
    );
  }
  return (
    <PayPalCardFields
      createOrder={createTestnetOrder}
      onApprove={onApproveTestnet}
      onError={onError}
      onCancel={onCancel}
      cancelLabel={cancelLabel}
      submitLabel={submitLabel}
      submitVariant={submitVariant}
      disabled={disabled}
      error={error}
      notice={notice}
    />
  );
};
