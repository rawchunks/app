import React, { useContext, useEffect, useId, useMemo, useState } from 'react';
import { QueryClientContext, useQuery } from '@tanstack/react-query';
import { ArrowUpRight, CheckCircle2, ExternalLink, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { useActiveAccount } from 'thirdweb/react';
import { isAddress as isEvmAddress, isValidENSName } from 'thirdweb/utils';
import { isAddress as isSvmAddress } from '@solana/kit';
import { formatUnits } from 'viem';
import type { EvmNetworkId } from '@compose-market/sdk/chains';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { useChain } from '@/contexts/network';
import { useSelectedUserAddress } from '@/hooks/use-address';
import {
  classifyNetwork,
  getEvmChainObject,
  isEvmNetwork,
  isSolanaNetwork,
} from '@/lib/chain/registry';
import { address as formatAddress, tx as formatTx } from '@/lib/format';
import {
  parseAmount,
  readBalance as readEvmBalance,
  send as sendEvm,
  type Balance,
  type Receipt,
} from '@/lib/evm/send';
import {
  readBalance as readSvmBalance,
  send as sendSvm,
} from '@/lib/svm/send';
import { cn } from '@/lib/utils';
import { NetworkGlyph, NetworkSelector } from './network';

type Asset = 'usdc' | 'native' | 'custom';

export interface Props {
  onBack: () => void;
  onDone: () => void;
}

function formatDisplay(value: bigint, decimals: number): string {
  const full = formatUnits(value, decimals);
  const [wholeRaw, fracRaw = ''] = full.split('.');
  const whole = BigInt(wholeRaw || '0').toLocaleString('en-US');
  const maxFrac = decimals <= 6 ? 2 : 4;
  if (!fracRaw) {
    return decimals <= 6 ? `${whole}.00` : whole;
  }
  const sliced = fracRaw.slice(0, maxFrac);
  if (decimals <= 6) {
    return `${whole}.${sliced.padEnd(2, '0')}`;
  }
  let trimmed = sliced;
  while (trimmed.endsWith('0')) trimmed = trimmed.slice(0, -1);
  return trimmed ? `${whole}.${trimmed}` : whole;
}

export const SendPanel: React.FC<Props> = ({ onBack, onDone }) => {
  const account = useActiveAccount();
  const queryClient = useContext(QueryClientContext) ?? null;
  const { chains, selectedNetwork, getChainByNetworkId } = useChain();
  const {
    evmAddress,
    svmAddress,
    assertCurrent,
    captureSolanaOperation,
  } = useSelectedUserAddress();

  const sendChains = useMemo(
    () => chains.filter((c) => classifyNetwork(c.network, c).family !== 'tempo'),
    [chains],
  );
  const activeChain = selectedNetwork ? getChainByNetworkId(selectedNetwork) : undefined;
  const isEvm = Boolean(activeChain && isEvmNetwork(activeChain.network));
  const isSolana = Boolean(activeChain && isSolanaNetwork(activeChain.network));
  const owner = isEvm ? (account?.address ?? evmAddress) : svmAddress;
  const nativeSymbol = isEvm ? 'ETH' : 'SOL';
  const defaultAsset = activeChain?.asset ?? 'USDC';

  const [asset, setAsset] = useState<Asset>('usdc');
  const [customToken, setCustomToken] = useState('');
  const [recipient, setRecipient] = useState('');
  const [amount, setAmount] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{
    tx: Receipt;
    amount: string;
    symbol: string;
    to: string;
  } | null>(null);

  const tokenFieldId = useId();
  const toFieldId = useId();
  const amountFieldId = useId();
  const errorId = useId();

  useEffect(() => {
    setAsset('usdc');
    setCustomToken('');
    setRecipient('');
    setAmount('');
    setError(null);
    setReceipt(null);
  }, [selectedNetwork]);

  const cleanCustomToken = customToken.trim();
  const validCustomToken = asset !== 'custom'
    ? true
    : isEvm
      ? isEvmAddress(cleanCustomToken)
      : isSvmAddress(cleanCustomToken);

  const tokenAddress = asset === 'usdc'
    ? activeChain?.assetAddress
    : asset === 'custom' && validCustomToken
      ? cleanCustomToken
      : undefined;

  const balanceEnabled = Boolean(
    activeChain &&
      owner &&
      (asset !== 'custom' || validCustomToken) &&
      (isEvm || (isSolana && activeChain.rpcUrl)),
  );

  const balanceQuery = useQuery<Balance>({
    queryKey: [
      'send-balance',
      activeChain?.network ?? null,
      owner ?? null,
      asset,
      tokenAddress ?? null,
    ],
    enabled: balanceEnabled,
    staleTime: 10_000,
    retry: false,
    queryFn: async () => {
      if (!activeChain || !owner) throw new Error('Wallet is not ready');
      if (isEvmNetwork(activeChain.network)) {
        const chain = getEvmChainObject(activeChain.network);
        if (!chain) throw new Error('Network configuration is unavailable');
        return readEvmBalance({
          chain,
          owner,
          tokenAddress: tokenAddress as `0x${string}` | undefined,
        });
      }
      if (isSolanaNetwork(activeChain.network)) {
        if (!activeChain.rpcUrl) throw new Error('Network RPC is unavailable');
        return readSvmBalance({
          network: activeChain.network,
          rpcUrl: activeChain.rpcUrl,
          owner,
          mint: tokenAddress,
          symbol: asset === 'usdc' ? activeChain.asset : undefined,
        });
      }
      throw new Error('Unsupported network');
    },
  });

  const balance = balanceQuery.data;
  const activeSymbol = balance?.symbol
    ?? (asset === 'usdc' ? defaultAsset : asset === 'native' ? nativeSymbol : 'TOKEN');
  const activeDecimals = balance?.decimals
    ?? (asset === 'usdc' ? (activeChain?.decimals ?? 6) : isEvm ? 18 : 9);

  const trimmedRecipient = recipient.trim();
  const recipientValid = !trimmedRecipient
    ? false
    : isEvm
      ? isEvmAddress(trimmedRecipient) || isValidENSName(trimmedRecipient)
      : isSvmAddress(trimmedRecipient);
  const isZeroAddress = Boolean(
    isEvm &&
      trimmedRecipient.toLowerCase() === '0x0000000000000000000000000000000000000000',
  );
  const isSelfRecipient = Boolean(
    trimmedRecipient &&
      owner &&
      (isEvm
        ? trimmedRecipient.toLowerCase() === owner.toLowerCase()
        : trimmedRecipient === owner),
  );

  const parsedAmount = useMemo(
    () => (amount.trim() ? parseAmount(amount, activeDecimals) : null),
    [amount, activeDecimals],
  );
  const overBalance = Boolean(
    parsedAmount !== null && balance !== undefined && parsedAmount > balance.value,
  );
  const invalidAmount = Boolean(amount.trim() && parsedAmount === null);
  const invalidRecipient = Boolean(
    trimmedRecipient && (!recipientValid || isZeroAddress || isSelfRecipient),
  );
  const invalidCustom = Boolean(asset === 'custom' && cleanCustomToken && !validCustomToken);

  const canSubmit = Boolean(
    activeChain &&
      owner &&
      balance &&
      recipientValid &&
      !isZeroAddress &&
      !isSelfRecipient &&
      parsedAmount !== null &&
      !overBalance &&
      (asset !== 'custom' || validCustomToken) &&
      !submitting,
  );

  const handleSelectAsset = (next: Asset) => {
    setAsset(next);
    setAmount('');
    setError(null);
  };

  const handleMax = () => {
    if (!balance || balance.value <= 0n) return;
    setError(null);
    setAmount(formatUnits(balance.value, balance.decimals));
  };

  const handleRefresh = () => {
    setError(null);
    void balanceQuery.refetch();
    void queryClient?.invalidateQueries({ queryKey: ['balances'] });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit || !activeChain || !balance) return;
    setSubmitting(true);
    setError(null);

    try {
      let tx: Receipt;
      if (isEvmNetwork(activeChain.network)) {
        const chain = getEvmChainObject(activeChain.network);
        if (!account || !chain) throw new Error('Wallet is not ready');
        tx = await sendEvm({
          network: activeChain.network as EvmNetworkId,
          chain,
          account,
          recipient: trimmedRecipient,
          amount,
          decimals: balance.decimals,
          symbol: balance.symbol,
          tokenAddress: tokenAddress as `0x${string}` | undefined,
          assertCurrent,
        });
      } else if (isSolanaNetwork(activeChain.network)) {
        const operation = captureSolanaOperation();
        tx = await sendSvm({
          operation,
          recipient: trimmedRecipient,
          amount,
          decimals: balance.decimals,
          symbol: balance.symbol,
          mint: tokenAddress,
        });
      } else {
        throw new Error('Unsupported network');
      }

      setReceipt({
        tx,
        amount: amount.trim(),
        symbol: balance.symbol,
        to: trimmedRecipient,
      });
      toast.success(`Sent ${amount.trim()} ${balance.symbol}`);
      void balanceQuery.refetch();
      void queryClient?.invalidateQueries({ queryKey: ['balances'] });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Transfer failed';
      setError(message);
      void balanceQuery.refetch();
      void queryClient?.invalidateQueries({ queryKey: ['balances'] });
    } finally {
      setSubmitting(false);
    }
  };

  if (receipt) {
    return (
      <div className="session-modal-content send-panel" aria-label="Transfer complete">
        <div className="send-receipt">
          <CheckCircle2 size={24} className="send-receipt-icon" aria-hidden="true" />
          <div className="send-receipt-stat">
            <span className="send-receipt-amount">
              {receipt.amount} {receipt.symbol}
            </span>
            <span className="send-receipt-meta">
              To {formatAddress(receipt.to, receipt.to)} · {activeChain?.name}
            </span>
          </div>
          {receipt.tx.explorerUrl && receipt.tx.explorerUrl !== '#' ? (
            <a
              href={receipt.tx.explorerUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="account-guide-pill send-receipt-link"
            >
              <span>{formatTx(receipt.tx.hash)}</span>
              <ExternalLink size={11} aria-hidden="true" />
            </a>
          ) : null}
        </div>

        <div className="session-actions-footer">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setReceipt(null);
              setAmount('');
              setError(null);
            }}
          >
            SEND ANOTHER
          </Button>
          <Button type="button" variant="primary" size="sm" className="btn-solid" onClick={onDone}>
            DONE
          </Button>
        </div>
      </div>
    );
  }

  const inlineError =
    error ??
    (invalidCustom
      ? `Enter a valid ${isEvm ? '0x token contract' : 'Solana token mint'} address.`
      : balanceQuery.isError
        ? (balanceQuery.error instanceof Error
            ? balanceQuery.error.message
            : 'Could not load balance.')
        : isZeroAddress
          ? 'Cannot send to the zero address.'
          : isSelfRecipient
            ? 'Recipient cannot be your own wallet.'
            : invalidRecipient
              ? `Enter a valid ${isEvm ? '0x address or ENS name' : 'Solana address'}.`
              : invalidAmount
            ? `Enter a positive amount (max ${activeDecimals} decimals).`
            : overBalance && balance
              ? `Amount exceeds available balance (${formatDisplay(balance.value, balance.decimals)} ${activeSymbol}).`
              : null);

  return (
    <form
      className="session-modal-content send-panel"
      onSubmit={(e) => void handleSubmit(e)}
      noValidate
    >
      <div className="session-balance-strip">
        <div className="session-balance-chain">
          <span>NETWORK</span>
          {sendChains.length > 1 ? (
            <NetworkSelector guide={false} networks={sendChains} />
          ) : activeChain ? (
            <span className="send-static-chain">
              <NetworkGlyph network={activeChain.network} name={activeChain.name} />
              <span>{activeChain.name}</span>
            </span>
          ) : null}
        </div>
        <div className="send-balance-right">
          <span className="session-balance-val">
            {balanceQuery.isLoading
              ? 'CHECKING…'
              : balance
                ? `${formatDisplay(balance.value, balance.decimals)} ${activeSymbol}`
                : asset === 'custom' && !validCustomToken
                  ? '—'
                  : `0.00 ${activeSymbol}`}
          </span>
          <Tooltip title="Refresh balance" position="left">
            <button
              type="button"
              className="session-icon-action-btn"
              onClick={handleRefresh}
              disabled={balanceQuery.isFetching || submitting}
              aria-label="Refresh balance"
            >
              <RefreshCw
                size={12}
                className={balanceQuery.isFetching ? 'spin' : undefined}
                aria-hidden="true"
              />
            </button>
          </Tooltip>
        </div>
      </div>

      <div className="session-section">
        <span className="session-section-label">ASSET</span>
        <div className="session-pills-row send-asset-pills" role="group" aria-label="Select asset">
          <button
            type="button"
            className={cn('session-pill-btn', asset === 'usdc' && 'active')}
            aria-pressed={asset === 'usdc'}
            disabled={submitting}
            onClick={() => handleSelectAsset('usdc')}
          >
            {defaultAsset}
          </button>
          <button
            type="button"
            className={cn('session-pill-btn', asset === 'native' && 'active')}
            aria-pressed={asset === 'native'}
            disabled={submitting}
            onClick={() => handleSelectAsset('native')}
          >
            {nativeSymbol}
          </button>
          <button
            type="button"
            className={cn('session-pill-btn', asset === 'custom' && 'active')}
            aria-pressed={asset === 'custom'}
            disabled={submitting}
            onClick={() => handleSelectAsset('custom')}
          >
            CUSTOM
          </button>
        </div>
      </div>

      {asset === 'custom' ? (
        <div className="session-section">
          <label className="session-section-label" htmlFor={tokenFieldId}>
            {isEvm ? 'TOKEN CONTRACT' : 'TOKEN MINT'}
          </label>
          <input
            id={tokenFieldId}
            type="text"
            className="cyber-input-field"
            value={customToken}
            onChange={(e) => {
              setError(null);
              setCustomToken(e.target.value);
            }}
            placeholder={isEvm ? '0x… ERC-20 address' : 'SPL mint address'}
            autoComplete="off"
            spellCheck={false}
            disabled={submitting}
            aria-invalid={invalidCustom || undefined}
            aria-describedby={inlineError ? errorId : undefined}
          />
        </div>
      ) : null}

      <div className="session-section">
        <label className="session-section-label" htmlFor={toFieldId}>
          TO
        </label>
        <input
          id={toFieldId}
          type="text"
          className="cyber-input-field"
          value={recipient}
          onChange={(e) => {
            setError(null);
            setRecipient(e.target.value);
          }}
          placeholder={isEvm ? '0x… or ENS name' : 'Solana address'}
          autoComplete="off"
          spellCheck={false}
          disabled={submitting}
          aria-invalid={invalidRecipient || undefined}
          aria-describedby={inlineError ? errorId : undefined}
        />
      </div>

      <div className="session-section">
        <div className="session-section-head">
          <label className="session-section-label" htmlFor={amountFieldId}>
            AMOUNT
          </label>
          <span className="session-section-val">{activeSymbol}</span>
        </div>
        <div className="session-custom-row">
          <input
            id={amountFieldId}
            type="text"
            inputMode="decimal"
            className="cyber-input-field"
            value={amount}
            onChange={(e) => {
              setError(null);
              setAmount(e.target.value);
            }}
            placeholder="0.00"
            autoComplete="off"
            disabled={submitting}
            aria-invalid={invalidAmount || overBalance || undefined}
            aria-describedby={inlineError ? errorId : undefined}
          />
          <button
            type="button"
            className="session-pill-btn send-max-btn"
            disabled={!balance || balance.value <= 0n || submitting}
            onClick={handleMax}
          >
            MAX
          </button>
        </div>
      </div>

      {inlineError ? (
        <div id={errorId} className="alert alert-error" role="alert">
          <span>{inlineError}</span>
        </div>
      ) : null}

      <div className="session-actions-footer">
        <Button type="button" variant="ghost" size="sm" disabled={submitting} onClick={onBack}>
          ← ACCOUNT
        </Button>
        <div className="session-actions-btns">
          <Button
            type="submit"
            variant="primary"
            size="sm"
            className="btn-solid"
            disabled={!canSubmit}
          >
            <ArrowUpRight size={12} aria-hidden="true" />
            <span>{submitting ? 'SENDING…' : 'SEND'}</span>
          </Button>
        </div>
      </div>
    </form>
  );
};
