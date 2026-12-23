import React, { useMemo, useState } from 'react';
import { Camera, Check, Copy, ExternalLink, Globe, Pencil, User, X } from 'lucide-react';
import { toast } from 'sonner';
import type { SocialLinkRecord } from '@/hooks/use-profile';
import { Tooltip } from '@/components/ui/tooltip';
import { CreatorSocialBadges } from './badges';
import { formatCreatorShortAddress, sanitizeCreatorNickname } from './catalog';
import { resolveCreatorWallets, type CreatorWalletEntry } from './wallets';

export type CreatorCardVariant = 'profile' | 'creator' | 'account' | 'preview';

export interface CreatorCardProps {
  variant?: CreatorCardVariant;
  address?: string | null;
  addresses?: Iterable<string> | null;
  songs?: Array<{ creator?: string | null; network?: string | null }> | null;
  wallets?: CreatorWalletEntry[];
  nickname?: string | null;
  avatar?: string | null;
  bio?: string | null;
  banner?: string | null;
  socials?: SocialLinkRecord[] | null;
  explorerUrl?: string | null;
  onEdit?: () => void;
  onPreview?: () => void;
  onUploadBanner?: () => void;
  onRemoveBanner?: () => void;
  onUploadAvatar?: () => void;
  onRemoveAvatar?: () => void;
  statsSlot?: React.ReactNode;
  badgeSlot?: React.ReactNode;
  isCreator?: boolean;
  dataGuide?: string;
  className?: string;
}

const VARIANT_CLASS: Record<CreatorCardVariant, string> = {
  profile: 'variant-profile',
  creator: 'variant-creator',
  account: 'variant-connector',
  preview: 'variant-editor-preview',
};

export const CreatorCard: React.FC<CreatorCardProps> = ({
  variant = 'profile',
  address,
  addresses,
  songs,
  wallets,
  nickname,
  avatar,
  bio,
  banner,
  socials,
  explorerUrl,
  onEdit,
  onPreview,
  onUploadBanner,
  onRemoveBanner,
  onUploadAvatar,
  onRemoveAvatar,
  statsSlot,
  badgeSlot,
  isCreator = false,
  dataGuide,
  className = '',
}) => {
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);
  const cleanNickname = sanitizeCreatorNickname(nickname, address);
  const shortAddr = formatCreatorShortAddress(address);
  const isPreview = variant === 'preview';
  const isCreatorPage = variant === 'creator';
  const isAccountSheet = variant === 'account';
  const primaryTitle = cleanNickname || (isAccountSheet ? 'YOUR ACCOUNT' : shortAddr || 'CREATOR');

  const resolvedWallets: CreatorWalletEntry[] = useMemo(() => {
    if (isAccountSheet) return [];
    if (Array.isArray(wallets) && wallets.length > 0) {
      return wallets;
    }
    return resolveCreatorWallets({
      primaryAddress: address,
      addresses,
      songs,
      explicitExplorerUrl: explorerUrl,
    });
  }, [isAccountSheet, wallets, address, addresses, songs, explorerUrl]);

  const handleCopyWallet = (
    e: React.MouseEvent,
    targetAddress: string,
    chainTag: 'EVM' | 'SVM',
    networkName: string,
  ) => {
    e.stopPropagation();
    if (!targetAddress) return;
    navigator.clipboard?.writeText(targetAddress);
    setCopiedAddr(targetAddress);
    toast.success(`${chainTag} (${networkName}) address copied`);
    window.setTimeout(() => setCopiedAddr((prev) => (prev === targetAddress ? null : prev)), 1800);
  };

  return (
    <div
      className={`creator-card-group ${VARIANT_CLASS[variant]} ${banner ? 'has-banner' : ''} ${onEdit ? 'is-editable' : ''} ${className}`.trim()}
      data-guide={dataGuide ?? (variant === 'profile' ? 'profile-profile' : undefined)}
    >
      <div
        className={`creator-card-banner ${isPreview ? 'is-interactive' : ''}`}
        onClick={isPreview ? onUploadBanner : undefined}
        onKeyDown={
          isPreview
            ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onUploadBanner?.();
              }
            }
            : undefined
        }
        role={isPreview ? 'button' : undefined}
        tabIndex={isPreview ? 0 : undefined}
        aria-label={isPreview ? 'Upload profile banner' : undefined}
        style={
          banner
            ? {
              backgroundImage: `linear-gradient(90deg, rgba(0, 0, 0, 0.86) 0%, rgba(0, 0, 0, 0.44) 55%, rgba(0, 0, 0, 0.2) 100%), url(${banner})`,
            }
            : undefined
        }
        aria-hidden={!isPreview}
      >
        {isPreview && (
          <span className="creator-card-banner-camera" aria-hidden="true">
            <Camera size={14} />
          </span>
        )}
      </div>

      {onEdit && (
        <div className="creator-card-edit-top-right">
          <Tooltip title="Edit Profile" position="top">
            <button
              type="button"
              className="creator-card-icon-action"
              onClick={onEdit}
              aria-label="Edit profile"
            >
              <Pencil size={11} />
            </button>
          </Tooltip>
        </div>
      )}

      {isPreview && banner && onRemoveBanner && (
        <div className="creator-card-banner-edit-controls">
          <button
            type="button"
            className="creator-card-media-clear-btn"
            onClick={(e) => {
              e.stopPropagation();
              onRemoveBanner();
            }}
            aria-label="Remove banner"
          >
            <X size={11} />
          </button>
        </div>
      )}

      <div className="creator-card-body">
        <div
          className={`creator-card-avatar-wrap ${isPreview ? 'is-interactive' : ''}`}
          onClick={isPreview ? onUploadAvatar : undefined}
          onKeyDown={
            isPreview
              ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onUploadAvatar?.();
                }
              }
              : undefined
          }
          role={isPreview ? 'button' : undefined}
          tabIndex={isPreview ? 0 : undefined}
          aria-label={isPreview ? 'Upload profile avatar' : undefined}
        >
          {avatar ? (
            <img src={avatar} alt={primaryTitle} className="creator-card-avatar-img" />
          ) : (
            <div className="creator-card-avatar-fallback">
              <User size={18} />
            </div>
          )}
          {isPreview && (
            <span className="creator-card-avatar-camera" aria-hidden="true">
              <Camera size={12} />
            </span>
          )}
          {isPreview && avatar && onRemoveAvatar && (
            <button
              type="button"
              className="creator-card-avatar-clear-btn"
              onClick={(e) => {
                e.stopPropagation();
                onRemoveAvatar();
              }}
              aria-label="Remove avatar"
            >
              <X size={9} />
            </button>
          )}
        </div>

        <div className="creator-card-main">
          <div className="creator-card-head-row">
            <div className="creator-card-title-cluster">
              <span className="creator-card-name">{primaryTitle}</span>

              {isCreatorPage
                ? resolvedWallets.map((w) =>
                  w.explorerUrl ? (
                    <Tooltip
                      key={`${w.chainTag}:${w.address}`}
                      title={`View ${w.chainTag} Address (${w.networkName})`}
                      description={formatCreatorShortAddress(w.address) || w.address}
                      position="top"
                    >
                      <a
                        href={w.explorerUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="creator-card-wallet-copy-pill creator-card-wallet-ext"
                        aria-label={`View ${w.chainTag} address (${w.networkName})`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <span className="creator-card-wallet-chain">{w.chainTag}</span>
                        <ExternalLink size={10} />
                      </a>
                    </Tooltip>
                  ) : null,
                )
                : resolvedWallets.map((w) => {
                  const isThisCopied = copiedAddr === w.address;
                  const formatted = formatCreatorShortAddress(w.address);
                  return (
                    <Tooltip
                      key={`${w.chainTag}:${w.address}`}
                      title={`Copy ${w.chainTag} Address (${w.networkName})`}
                      description={formatted || w.address}
                      position="top"
                    >
                      <button
                        type="button"
                        className="creator-card-wallet-copy-pill"
                        onClick={(e) => handleCopyWallet(e, w.address, w.chainTag, w.networkName)}
                        aria-label={`Copy ${w.chainTag} address (${w.networkName})`}
                      >
                        <span className="creator-card-wallet-chain">{w.chainTag}</span>
                        {cleanNickname && formatted && (
                          <span className="creator-card-wallet-text">{formatted}</span>
                        )}
                        {isThisCopied ? <Check size={11} /> : <Copy size={11} />}
                      </button>
                    </Tooltip>
                  );
                })}

              {onPreview && (
                <Tooltip
                  title="PUBLIC PROFILE"
                  description="Open your public artist page"
                  position="top"
                >
                  <button
                    type="button"
                    className="creator-card-icon-action accent"
                    onClick={onPreview}
                    aria-label="Preview public profile"
                  >
                    <Globe size={11} />
                  </button>
                </Tooltip>
              )}
            </div>
          </div>

          {(badgeSlot || isCreator) && (
            <div className="creator-tier-row">
              {badgeSlot ?? (
                <span className="cyber-badge cyber-badge-primary creator-tier-verified-badge">
                  <Check size={11} aria-hidden="true" />
                  <span>CREATOR</span>
                </span>
              )}
            </div>
          )}

          {bio && bio.trim() ? (
            <p className="creator-card-bio">{bio.trim()}</p>
          ) : isAccountSheet && onEdit ? (
            <button
              type="button"
              className="account-sheet-bio empty"
              onClick={onEdit}
            >
              Add a creator bio...
            </button>
          ) : null}

          {((Array.isArray(socials) && socials.length > 0) || statsSlot) && (
            <div className="creator-card-bottom-row">
              <CreatorSocialBadges
                socials={socials}
                compact
                className="creator-card-social-dock"
              />
              {statsSlot && <div className="creator-card-stats-row">{statsSlot}</div>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
