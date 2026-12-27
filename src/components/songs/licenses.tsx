import React, { useEffect, useRef, useState } from 'react';
import {
  CircleDollarSign,
  CreditCard,
  GitBranch,
  GitFork,
  ShieldCheck,
  Tag,
  Zap,
} from 'lucide-react';
import { CardCheckout } from '@/components/checkout/topup';
import { prepareViews, useGuideOwner } from '@/components/guide/owners';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Tooltip } from '@/components/ui/tooltip';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { useLicense } from '@/hooks/use-license';
import { warmCheckout } from '@/lib/checkout';
import { weiToUsdc } from '@/lib/format';
import { openGate } from '@/lib/gate';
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
  const [confirm, setConfirm] = useState(false);
  const [cardMode, setCardMode] = useState(false);

  const { userAddress, readAddress } = useSelectedUserAddress();
  const displayAddress = userAddress ?? readAddress;

  const {
    data,
    buy,
    buyWithCredits,
    completeCardLicense,
    creditsPending,
    remix,
    pending,
    error,
    sold,
    salesError,
  } = useLicense(song, onEditSong, placement === 'profile', placement === 'profile', confirm);

  const openModal = () => {
    setCardMode(false);
    setConfirm(true);
  };

  const closeModal = () => {
    setConfirm(false);
    setCardMode(false);
  };

  useEffect(() => {
    if (!confirm) return;
    warmCheckout();
  }, [confirm]);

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
      if (
        song.source ||
        song.is_remix ||
        data?.owned ||
        pending ||
        (song.licenses ?? 0) <= 0 ||
        !song.chain_song_id
      ) {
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

  const effectivePrice = data?.price;
  const hasPrice = effectivePrice !== undefined || song.license_price != null;
  const priceUsd =
    effectivePrice !== undefined
      ? weiToUsdc(effectivePrice.toString())
      : (song.license_price ?? 0);
  const priceDisplay = priceUsd.toFixed(2);

  const handleBuyWithCredits = async () => {
    if (pending) return;
    if (!displayAddress) {
      closeModal();
      void openGate({ steps: ['login', 'terms'], force: true });
      return;
    }
    const ok = await buyWithCredits();
    if (ok) closeModal();
  };

  const handleOpenCardCheckout = () => {
    if (pending) return;
    warmCheckout();
    setCardMode(true);
  };

  const handleBuyWithCrypto = () => {
    closeModal();
    void buy();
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
          description={pending ? 'Confirming purchase…' : error?.message || (hasPrice ? `$${priceDisplay}` : 'Unavailable')}
        >
          <Button
            variant="accent"
            size="sm"
            onClick={openModal}
            disabled={pending || (song.licenses ?? 0) <= 0 || !song.chain_song_id}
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
        className={cardMode ? 'session-modal studio-checkout-modal' : 'session-modal'}
      >
        <div className="session-modal-content">
          {cardMode ? (
            <div className="session-tab-panel session-card-stage">
              <CardCheckout
                compact
                active={confirm && cardMode}
                intent={{
                  kind: 'license',
                  songId: song.id,
                  title: song.title,
                  priceUsd,
                }}
                cancelLabel="← BACK"
                onComplete={async () => {
                  await completeCardLicense();
                  closeModal();
                }}
                onCancel={() => setCardMode(false)}
                onAuthRedirect={closeModal}
              />
            </div>
          ) : (
            <>
              <div className="session-info-strip">
                <Tag className="session-info-icon" size={18} />
                <div className="session-info-text">
                  <span className="session-info-title">{song.title.toUpperCase()}</span>
                  <span className="session-info-desc">
                    Non-exclusive platform license for stem access and publishing remixes on Rawchunks. Does not transfer underlying rights, guarantee third-party clearance, or grant off-platform rights.
                  </span>
                </div>
              </div>
              <div className="session-balance-strip">
                <span className="session-balance-chain">LICENSE PRICE</span>
                <span className="session-balance-val">{hasPrice ? `$${priceDisplay}` : '—'}</span>
              </div>
              <div className="session-notice-strip">
                <ShieldCheck className="session-notice-icon" size={14} />
                <span>80% to the creator and 20% to Rawchunks.</span>
              </div>
              {error && (
                <div className="alert alert-error" role="alert">
                  <span>{error.message}</span>
                </div>
              )}
              <div className="license-actions-footer">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={closeModal}
                  disabled={pending}
                >
                  CANCEL
                </Button>
                <div className="license-actions-pay-group">
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={pending}
                    onClick={() => void handleBuyWithCredits()}
                  >
                    <Zap size={13} />
                    <span>{creditsPending ? 'BUYING…' : 'CREDITS'}</span>
                  </Button>
                  <Button
                    type="button"
                    variant="accent"
                    size="sm"
                    disabled={pending}
                    onMouseEnter={() => warmCheckout()}
                    onFocus={() => warmCheckout()}
                    onClick={handleOpenCardCheckout}
                  >
                    <CreditCard size={13} />
                    <span>CARD</span>
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    className="btn-solid"
                    disabled={pending}
                    onClick={handleBuyWithCrypto}
                  >
                    <CircleDollarSign size={13} />
                    <span>CRYPTO</span>
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>
      </Modal>
    </>
  );
}
