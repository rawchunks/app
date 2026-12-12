import React, { useEffect, useRef, useState } from 'react';
import { CreditCard, GitBranch, GitFork, Loader2, ShieldCheck, Tag } from 'lucide-react';
import type { NetworkId } from '@compose-market/sdk/chains';
import { prepareViews, useGuideOwner } from '@/components/guide/owners';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { Modal } from '@/components/ui/modal';
import { Card } from '@/components/checkout/card';
import {
  getChainByNetwork,
  isSolanaNetwork,
} from '@/lib/chain/registry';
import { weiToUsdc } from '@/lib/format';
import { cleanError, stripeNetwork, warmOnramp } from '@/lib/onramp';
import { useChain } from '@/contexts/network';
import { useLicense } from '@/hooks/use-license';
import { useSelectedUserAddress } from '@/hooks/use-address';
import type { Song } from '@/lib/schema';

export const RemixBadge: React.FC<{ className?: string }> = ({ className = '' }) => (
  <Tooltip title="Remix">
    <span
      className={`cyber-badge cyber-badge-secondary remix-badge ${className}`.trim()}
      aria-label="Remix"
    >
      <GitBranch size={11} aria-hidden="true" />
      <span className="remix-badge-label">REMIX</span>
    </span>
  </Tooltip>
);

export function Licenses({
  song,
  onEditSong,
  placement,
  compact = false,
  remixLabel,
}: {
  song: Song;
  onEditSong?: (song: Song) => void;
  placement: 'market' | 'profile';
  compact?: boolean;
  remixLabel?: string;
}) {
  const {
    data,
    buy,
    prefetchLicense,
    completeCardLicense,
    remix,
    pending,
    error,
    sold,
    salesError,
  } = useLicense(song, onEditSong, placement === 'profile', placement === 'profile');
  const { evmAddress, svmAddress } = useSelectedUserAddress();
  const { getChainByNetworkId } = useChain();

  const songNetwork = (song.network as NetworkId | undefined) ?? undefined;
  const songChain = songNetwork
    ? (getChainByNetworkId(songNetwork) ?? getChainByNetwork(songNetwork))
    : undefined;

  const targetWallet =
    songNetwork && isSolanaNetwork(songNetwork) ? svmAddress : evmAddress;
  const cardNetworkSupported = Boolean(songNetwork && stripeNetwork(songNetwork));

  const [confirm, setConfirm] = useState(false);
  const [cardMode, setCardMode] = useState(false);
  const [cardError, setCardError] = useState<string | null>(null);
  const [prefetchedPrice, setPrefetchedPrice] = useState<bigint | null>(null);
  const [prefetching, setPrefetching] = useState(false);
  const prepareRef = useRef(prefetchLicense);
  prepareRef.current = prefetchLicense;

  const openModal = () => {
    setCardMode(false);
    setCardError(null);
    setPrefetchedPrice(null);
    setPrefetching(false);
    setConfirm(true);
  };

  const closeModal = () => {
    setConfirm(false);
    setCardMode(false);
    setCardError(null);
    setPrefetchedPrice(null);
    setPrefetching(false);
  };

  // #313: Pre-warm Stripe onramp when license modal opens
  useEffect(() => {
    if (!confirm || !songNetwork || !cardNetworkSupported || !targetWallet) return;
    warmOnramp({
      userAddress: targetWallet,
      network: songNetwork,
      walletAddress: targetWallet,
      prefetchIntent: true,
    });
  }, [cardNetworkSupported, confirm, songNetwork, targetWallet]);

  // Prefetch live license price for Stripe card checkout (cross-network supported without forced switch)
  useEffect(() => {
    if (!confirm || !cardMode) return;
    if (!songNetwork || !targetWallet || !cardNetworkSupported) {
      setPrefetchedPrice(null);
      setPrefetching(false);
      return;
    }
    let cancelled = false;
    setPrefetching(true);
    setCardError(null);

    void (async () => {
      try {
        const price = await prepareRef.current();
        if (!cancelled) {
          setPrefetchedPrice(price);
        }
      } catch (err) {
        if (!cancelled) {
          setPrefetchedPrice(null);
          setCardError(cleanError(err, err instanceof Error ? err.message : 'Unable to prepare license checkout.'));
        }
      } finally {
        if (!cancelled) {
          setPrefetching(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [confirm, cardMode, songNetwork, targetWallet, cardNetworkSupported]);

  const guideView = { confirm, cardMode };
  const guideViewRef = useRef(guideView);
  guideViewRef.current = guideView;
  useGuideOwner({
    id: 'license',
    scope: `${placement}:${song.id}`,
    handles: (step) => step.id === 'M5',
    prepare: ({ bind }) => {
      if (placement !== 'market') return;
      const id = bind('song', song.id);
      if (id !== song.id) return;
      if (song.source || song.is_remix || data?.owned || pending || song.licenses <= 0 || !song.chain_song_id) {
        return {
          target: 'card.license-status',
          entity: song.id,
          description: 'A license purchase is not available for this track.',
        };
      }
      if (cardMode) {
        return { unavailable: 'Finish or cancel the current card checkout before continuing.' };
      }
      return {
        ...prepareViews(
          guideView,
          () => guideViewRef.current,
          { confirm: setConfirm, cardMode: setCardMode },
          { confirm: true },
        ),
        target: 'license.review',
        entity: song.id,
        focus: '.session-balance-strip',
      };
    },
  });

  if (placement === 'market' && Boolean(song.source || song.is_remix)) {
    return <RemixBadge />;
  }

  const effectivePrice = prefetchedPrice ?? data?.price;
  const priceDisplay = effectivePrice !== undefined
    ? weiToUsdc(effectivePrice.toString()).toFixed(2)
    : song.license_price.toFixed(2);

  const handleOpenCardCheckout = () => {
    setCardError(null);
    setPrefetchedPrice(null);
    setCardMode(true);
  };

  const warmLicenseCheckout = () => {
    if (!songNetwork || !cardNetworkSupported || !targetWallet) return;
    warmOnramp({
      userAddress: targetWallet,
      network: songNetwork,
      walletAddress: targetWallet,
      prefetchIntent: true,
      sdk: true,
    });
  };

  return (
    <>
      {placement === 'profile' && !compact && (
        <Tooltip title="Licenses Sold" description={(salesError ?? error)?.message}>
          <Badge variant={sold ? 'secondary' : 'muted'}>
            {sold !== undefined
              ? `${sold} SOLD`
              : !song.chain_song_id
                ? '0 SOLD'
                : salesError || error
                  ? 'SALES UNAVAILABLE'
                  : 'LOADING SALES'}
          </Badge>
        </Tooltip>
      )}

      {placement === 'market' && !data?.owned && (
        <Tooltip
          title={pending ? 'Confirming…' : 'Remix this track'}
          description={pending ? 'Confirming purchase…' : error?.message || `$${priceDisplay}`}
        >
          <Button
            variant="accent"
            size="sm"
            onClick={openModal}
            disabled={pending || song.licenses <= 0 || !song.chain_song_id}
            data-guide="card.license-status"
            aria-label="Buy License"
            className={compact ? 'market-btn-icon' : ''}
          >
            <Tag size={13} />
            {!compact && <span>{pending ? 'Confirming…' : 'Buy License'}</span>}
          </Button>
        </Tooltip>
      )}

      {(data?.owned || (placement === 'profile' && compact)) && (
        <Tooltip
          title="Remix this track"
          description="Open stems in Audio Editor"
          style={placement === 'profile' ? { width: '100%' } : undefined}
        >
          <Button
            variant={placement === 'profile' ? 'primary' : 'accent'}
            size={placement === 'profile' ? 'xs' : 'sm'}
            onClick={() => {
              if (data?.owned) {
                void remix();
              } else if (onEditSong) {
                onEditSong(song);
              }
            }}
            disabled={pending}
            aria-label={remixLabel ?? 'Remix it'}
            className={compact && placement === 'market' ? 'market-btn-icon' : ''}
          >
            <GitFork size={13} />
            {(!compact || placement === 'profile') && (
              <span className={placement === 'market' ? 'remix-btn-label' : undefined}>
                {pending ? 'Opening…' : (remixLabel ?? 'Remix it')}
              </span>
            )}
          </Button>
        </Tooltip>
      )}

      <Modal
        guideOwner="license"
        guideAnchor="license.review"
        guideEntity={song.id}
        isOpen={confirm}
        onClose={closeModal}
        title="BUY LICENSE"
        size="md"
        className="session-modal"
      >
        <div className="session-modal-content">
          <div className="session-info-strip">
            <Tag className="session-info-icon" size={18} />
            <div className="session-info-text">
              <span className="session-info-title">{song.title.toUpperCase()}</span>
              <span className="session-info-desc">
                Non-exclusive license for stem access and publishing one remix on RawChunks. Does not transfer master copyright or grant off-platform commercial rights.
              </span>
            </div>
          </div>
          <div className="session-balance-strip">
            <span className="session-balance-chain">LICENSE PRICE</span>
            <span className="session-balance-val">${priceDisplay}</span>
          </div>
          {cardMode ? (
            !songNetwork || !cardNetworkSupported ? (
              <div className="license-network-gate">
                <div className="alert alert-warning" role="status">
                  <span>Card checkout is unavailable for this track network.</span>
                </div>
                <div className="session-actions-footer">
                  <div className="session-actions-btns">
                    <Button type="button" variant="ghost" size="sm" onClick={() => setCardMode(false)}>
                      BACK
                    </Button>
                  </div>
                </div>
              </div>
            ) : !targetWallet ? (
              <div className="license-network-gate">
                <div className="alert alert-error" role="alert">
                  <span>Connect your wallet to pay with card.</span>
                </div>
                <div className="session-actions-footer">
                  <div className="session-actions-btns">
                    <Button type="button" variant="ghost" size="sm" onClick={() => setCardMode(false)}>
                      BACK
                    </Button>
                  </div>
                </div>
              </div>
            ) : prefetching ? (
              <div className="card-status-panel" role="status" aria-live="polite">
                <Loader2 size={18} className="spin-icon card-status-icon" aria-hidden="true" />
                <span className="card-status-title">Checking license availability…</span>
              </div>
            ) : cardError || prefetchedPrice === null ? (
              <div className="license-network-gate">
                <div className="alert alert-error" role="alert">
                  <span>{cardError || 'License checkout is currently unavailable.'}</span>
                </div>
                <div className="session-actions-footer">
                  <div className="session-actions-btns">
                    <Button type="button" variant="ghost" size="sm" onClick={() => setCardMode(false)}>
                      BACK
                    </Button>
                  </div>
                </div>
              </div>
            ) : (
              <Card
                purpose="license"
                network={songNetwork}
                walletAddress={targetWallet}
                destinationAmount={weiToUsdc(prefetchedPrice.toString()).toFixed(2)}
                destinationAtomics={prefetchedPrice.toString()}
                asset={songChain?.asset}
                decimals={songChain?.decimals}
                rpcUrl={songChain?.rpcUrl}
                assetAddress={songChain?.assetAddress}
                creditsLabel="Remix License"
                cancelLabel="BACK"
                notice="80% to the creator and 20% to Rawchunks."
                onFulfilled={async (fulfilled) => {
                  await completeCardLicense(fulfilled, prefetchedPrice);
                  closeModal();
                }}
                onCancel={() => setCardMode(false)}
              />
            )
          ) : (
            <>
              <div className="session-notice-strip">
                <ShieldCheck className="session-notice-icon" size={14} />
                <span>80% to the creator and 20% to Rawchunks.</span>
              </div>
              {error && (
                <div className="alert alert-error" role="alert">
                  <span>{error.message}</span>
                </div>
              )}
              <div className="modal-footer-row session-actions-footer">
                <Button type="button" variant="ghost" size="sm" onClick={closeModal} disabled={pending}>
                  CANCEL
                </Button>
                <Button
                  type="button"
                  variant="accent"
                  size="sm"
                  disabled={pending}
                  onMouseEnter={warmLicenseCheckout}
                  onFocus={warmLicenseCheckout}
                  onClick={handleOpenCardCheckout}
                >
                  <CreditCard size={13} />
                  <span>PAY WITH CARD</span>
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  className="btn-solid"
                  disabled={pending}
                  onClick={() => {
                    closeModal();
                    void buy();
                  }}
                >
                  Buy License
                </Button>
              </div>
            </>
          )}
        </div>
      </Modal>
    </>
  );
}
