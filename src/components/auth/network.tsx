import React, { useRef, useState } from 'react';
import { Globe, RefreshCw } from 'lucide-react';
import type { NetworkId } from '@compose-market/sdk/chains';
import { useGuideOwner, prepareViews } from '@/components/guide/owners';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@/components/ui/select';
import { useChain } from '@/contexts/network';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { useMultiChainBalance } from '@/hooks/use-multichain';
import { networkLogo, type AppChain } from '@/lib/chain/registry';
import { cn } from '@/lib/utils';

export interface NetworkGlyphProps {
  network: string | null | undefined;
  name?: string;
  className?: string;
}

export const NetworkGlyph: React.FC<NetworkGlyphProps> = ({
  network,
  name,
  className,
}) => {
  const logo = network ? networkLogo(network) : undefined;
  if (logo) {
    return (
      <img
        src={logo}
        alt=""
        className={cn('glyph', className)}
        loading="lazy"
        decoding="async"
      />
    );
  }
  return <Globe className={cn('glyph glyph-icon', className)} aria-label={name} />;
};

export interface NetworkSelectorProps {
  className?: string;
  guide?: boolean;
  networks?: AppChain[];
}

export const NetworkSelector: React.FC<NetworkSelectorProps> = ({
  className,
  guide = true,
  networks,
}) => {
  const { evmAddress, svmAddress } = useSelectedUserAddress();
  const { selectedNetwork, setSelectedNetwork, chains, getChainByNetworkId, error, retry } = useChain();
  const available = networks ?? chains;
  const { data: balances } = useMultiChainBalance({ evmAddress, svmAddress });

  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;

  useGuideOwner({
    id: 'network',
    scope: guide ? (selectedNetwork ?? 'loading') : `modal:${selectedNetwork ?? 'loading'}`,
    handles: (step) => guide && step.id === 'F5',
    prepare: () => ({
      ...prepareViews({ open }, () => ({ open: openRef.current }), { open: setOpen }, { open: true }),
      target: 'funding.network-menu',
      focus: '[aria-selected="true"]',
    }),
  });

  const current = selectedNetwork ? getChainByNetworkId(selectedNetwork) : undefined;

  if (!selectedNetwork || available.length === 0) {
    if (error) {
      return (
        <button
          type="button"
          onClick={retry}
          aria-label="Retry loading networks"
          className={cn('account-network-trigger', className)}
        >
          <RefreshCw size={12} aria-hidden="true" />
          <span className="account-network-name">Retry</span>
        </button>
      );
    }
    return (
      <button
        type="button"
        disabled
        aria-label="Loading payment networks"
        className={cn('account-network-trigger', className)}
      >
        <span className="account-network-name">Loading…</span>
      </button>
    );
  }

  return (
    <Select
      open={open}
      onOpenChange={setOpen}
      value={selectedNetwork}
      onValueChange={(value) => setSelectedNetwork(value as NetworkId)}
    >
      <SelectTrigger className={cn('account-network-trigger', className)} aria-label="Payment network">
        <NetworkGlyph network={selectedNetwork} name={current?.name} />
        {current?.name ? <span className="account-network-name">{current.name}</span> : null}
      </SelectTrigger>
      <SelectContent
        data-guide={guide ? 'funding.network-menu' : undefined}
        className="account-network-content"
        align="end"
        sheetTitle="PAYMENT NETWORK"
      >
        {available.map((network) => {
          const balance = balances?.find((b) => b.network === network.network);
          return (
            <SelectItem key={network.network} value={network.network}>
              <NetworkGlyph network={network.network} name={network.name} />
              <b>{network.name}</b>
              {balance ? <span>${balance.formatted}</span> : null}
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
};
