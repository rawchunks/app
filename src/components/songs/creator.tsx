import React from 'react';
import { ExternalLink, User } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { useProfile } from '@/hooks/use-profile';
import {
  getChainByNetwork,
  getExplorerTxUrl,
  getExplorerUrl,
  isSolanaNetwork,
} from '@/lib/chain/registry';
import { address as formatAddress } from '@/lib/format';
import { navigateToCreator } from '@/lib/routes';

export const resolveNetworkName = (network?: string | null): string => {
  if (!network) return '';
  const registered = getChainByNetwork(network);
  if (registered?.name) return registered.name;
  if (isSolanaNetwork(network)) return 'Solana';
  return '';
};

export const resolveTxUrl = (
  network?: string | null,
  txHash?: string | null,
  txUrl?: string | null,
): string | null => {
  if (txUrl && txUrl.trim() !== '' && txUrl !== '#') return txUrl;
  if (!txHash || !network) return null;
  try {
    const resolved = getExplorerTxUrl(network, txHash);
    return resolved && resolved !== '#' ? resolved : null;
  } catch {
    return null;
  }
};

export interface CreatorSlotProps {
  address?: string;
  network?: string;
  onSelectCreator?: (address: string) => void;
}

export const CreatorSlot: React.FC<CreatorSlotProps> = ({
  address,
  network,
  onSelectCreator,
}) => {
  const { nickname, avatar } = useProfile(address);

  if (!address) {
    return (
      <div className="market-card-row-creator">
        <span className="market-creator-none">—</span>
      </div>
    );
  }

  const displayName = nickname?.trim() || formatAddress(address);

  let explorerUrl: string | null = null;
  if (network) {
    try {
      const resolved = getExplorerUrl(network, 'address', address);
      if (resolved && resolved !== '#') explorerUrl = resolved;
    } catch {
      explorerUrl = null;
    }
  }

  return (
    <div className="market-card-row-creator">
      <Tooltip
        title={displayName}
        description="Open creator studio"
        className="market-creator-info-wrap"
      >
        <button
          type="button"
          className="market-creator-info clickable"
          aria-label={`Open ${displayName}`}
          onClick={(e) => {
            e.stopPropagation();
            if (onSelectCreator) {
              onSelectCreator(address);
            } else {
              navigateToCreator(address);
            }
          }}
        >
          {avatar ? (
            <img src={avatar} alt={displayName} className="market-creator-avatar" />
          ) : (
            <div className="market-creator-avatar-placeholder">
              <User size={12} />
            </div>
          )}
          <span className="market-creator-name">{displayName}</span>
        </button>
      </Tooltip>

      {explorerUrl ? (
        <Tooltip title="Creator's Address" description={address}>
          <a
            href={explorerUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="market-creator-link"
            onClick={(e) => e.stopPropagation()}
            aria-label="Creator's Address"
          >
            <ExternalLink size={12} />
          </a>
        </Tooltip>
      ) : null}
    </div>
  );
};
