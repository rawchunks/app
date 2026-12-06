import React, { useRef } from 'react';
import {
  Play,
  Pause,
  ExternalLink,
  Disc3,
  Download,
  Headphones,
  Share2,
  MoreHorizontal,
  Trash2,
  Film,
  ShieldCheck,
} from 'lucide-react';
import { Tooltip } from '../daw/tooltip';
import { Popover } from '../popover';
import { useLicense } from '../../hooks/use-license';
import {
  classifySongNetwork,
  formatUsd,
  getNetworkLogo,
  type NetworkFilter,
} from '../../hooks/use-earnings';
import {
  resolveNetworkName,
  resolveTxUrl,
} from './card';
import { GenreBadges } from '../dashboard/genres';
import { navigateToSong } from '../../lib/routes';
import type { Song, SongEarningsItem } from '../../lib/schema';

export interface AssetProps {
  song: Song;
  creatorHandle?: string | null;
  versionNumber?: number | null;
  earning?: SongEarningsItem;
  networkFilter?: NetworkFilter;
  albumTitle: string | null;
  albumCover: string | null;
  isPlayingThis: boolean;
  onPlayToggle: () => void;
  isMenuOpen?: boolean;
  onToggleMenu?: () => void;
  onAddToAlbum?: (song: Song) => void;
  onDirectVideo?: (song: Song) => void;
  onCheckOriginality?: (song: Song) => void;
  onDownload?: (song: Song) => void;
  onShare?: (song: Song) => void;
  onDelete?: (id: string) => void;
}

/**
 * Published & Monetized Catalog Asset Row (/dashboard).
 * Displays per-song profit (licenses + streams), license inventory (sold vs remaining),
 * recorded public plays, multi-album assignment, and settlement receipt link.
 */
export const Asset: React.FC<AssetProps> = ({
  song,
  creatorHandle,
  versionNumber = null,
  earning,
  networkFilter = 'all',
  albumTitle,
  albumCover,
  isPlayingThis,
  onPlayToggle,
  isMenuOpen = false,
  onToggleMenu,
  onAddToAlbum,
  onDirectVideo,
  onCheckOriginality,
  onDownload,
  onShare,
  onDelete,
}) => {
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const { data: liveLicense, sold: liveSold } = useLicense(song);

  const effectiveNetwork = song.network || earning?.network || null;
  const { family: songNetFamily } = classifySongNetwork(effectiveNetwork);
  const matchesSelectedNetwork =
    !networkFilter ||
    networkFilter === 'all' ||
    songNetFamily === networkFilter ||
    (effectiveNetwork || '').toLowerCase() === networkFilter;

  const licensesSold = matchesSelectedNetwork
    ? Math.max(earning?.licensesSold ?? 0, liveSold ?? 0)
    : (earning?.licensesSold ?? 0);
  const licensesRemaining =
    liveLicense?.remaining !== undefined
      ? Number(liveLicense.remaining)
      : earning?.licensesRemaining !== undefined
        ? earning.licensesRemaining
        : song.licenses;
  const licensesMinted = Math.max(
    earning?.licensesMinted ?? 0,
    song.licenses,
    licensesSold + licensesRemaining,
  );

  const licensePrice = earning?.licensePriceUsd ?? song.license_price ?? 0;
  const streamPrice = earning?.streamPriceUsd ?? song.stream_price ?? 0;
  const computedLicProfit = matchesSelectedNetwork
    ? Number((licensesSold * licensePrice * 0.8).toFixed(6))
    : 0;
  const licenseProfitUsd = matchesSelectedNetwork
    ? Math.max(earning?.licenseProfitUsd ?? 0, computedLicProfit)
    : (earning?.licenseProfitUsd ?? 0);
  const streamProfitUsd = earning?.streamProfitUsd ?? 0;
  const totalProfitUsd = Number((licenseProfitUsd + streamProfitUsd).toFixed(6));
  const plays = Math.max(earning?.plays ?? 0, song.plays ?? 0);

  const netLogo = getNetworkLogo(effectiveNetwork || earning?.networkFamily);
  const netName = resolveNetworkName(effectiveNetwork) || earning?.networkLabel || 'Published';
  const txUrl =
    earning?.explorerUrl ||
    resolveTxUrl(effectiveNetwork || undefined, song.tx_hash || earning?.txHash || undefined, song.tx_url);

  const coverSrc =
    song.image && song.image.trim() !== ''
      ? song.image
      : albumCover && albumCover.trim() !== ''
        ? albumCover
        : '/branding/mark.svg';
  const isFallbackCover = coverSrc === '/branding/mark.svg';
  const soldRatio =
    licensesMinted > 0 ? Math.min(100, Math.round((licensesSold / licensesMinted) * 100)) : 0;
  const songGenres = [
    ...(Array.isArray(song.genres) ? song.genres : []),
    ...(Array.isArray(earning?.genres) ? earning.genres : []),
  ];

  return (
    <div
      data-guide-entity={song.id}
      className={`earn-list-row ${isPlayingThis ? 'playing' : ''}`}
      role="row"
    >
      {/* Track Identity (Single Play/Pause Trigger on Cover Thumbnail) */}
      <div className="earn-list-cell earn-cell-track" role="cell">
        <button
          type="button"
          className={`finder-list-thumb-btn ${isPlayingThis ? 'active' : ''}`}
          onClick={onPlayToggle}
          aria-label={isPlayingThis ? `Pause ${song.title}` : `Play ${song.title}`}
        >
          <img
            src={coverSrc}
            alt={song.title}
            className={`finder-list-thumb ${isFallbackCover ? 'fallback' : ''}`}
            loading="lazy"
          />
          <span className="finder-list-thumb-overlay" aria-hidden="true">
            {isPlayingThis ? <Pause size={12} /> : <Play size={12} />}
          </span>
        </button>

        <div className="earn-track-meta">
          <div className="finder-list-title-wrap">
            <button
              type="button"
              className="finder-list-title song-title-link"
              title={`Open ${song.title}`}
              onClick={(e) => {
                e.stopPropagation();
                navigateToSong(creatorHandle?.trim() || song.creator, song.title, song.id);
              }}
            >
              {song.title}
            </button>
            {versionNumber !== null && versionNumber !== undefined && (
              <span
                className="board-take-badge-pill selected"
                aria-label={`Version ${versionNumber}`}
              >
                #{versionNumber}
              </span>
            )}
          </div>
          <div className="earn-track-subrow">
            {onAddToAlbum ? (
              <button
                type="button"
                className="earn-album-sub earn-album-sub-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onAddToAlbum(song);
                }}
                title={albumTitle ? `Albums: ${albumTitle}` : 'Add to Album'}
              >
                <Disc3 size={10} />
                <span>{albumTitle || 'SINGLE'}</span>
              </button>
            ) : (
              <span className="earn-album-sub">
                <Disc3 size={10} />
                <span>{albumTitle || 'SINGLE'}</span>
              </span>
            )}
            <GenreBadges genres={songGenres} />
          </div>
        </div>
      </div>

      {/* Network */}
      <div className="earn-list-cell earn-cell-network" role="cell">
        <div className="earn-network-pill">
          {netLogo && <img src={netLogo} alt={netName} className="earn-network-logo" />}
          <span className="earn-network-name">{netName}</span>
          {txUrl && (
            <Tooltip title="Transaction Receipt" description={txUrl}>
              <a
                href={txUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="earn-tx-link"
                aria-label="View transaction receipt"
              >
                <ExternalLink size={11} />
              </a>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Profit (Licenses + Streams) */}
      <div className="earn-list-cell earn-cell-profit" role="cell">
        <Tooltip
          title="Creator Profit (80%)"
          description={`Licenses: ${formatUsd(licenseProfitUsd)} • Streams: ${formatUsd(streamProfitUsd)}`}
        >
          <div className="earn-profit-stack">
            <span className={`earn-profit-total ${totalProfitUsd > 0 ? 'positive' : ''}`}>
              {formatUsd(totalProfitUsd)}
            </span>
            <span className="earn-profit-sub">
              L {formatUsd(licenseProfitUsd)} · S {formatUsd(streamProfitUsd)}
            </span>
          </div>
        </Tooltip>
      </div>

      {/* Licenses Sold / Remaining */}
      <div className="earn-list-cell earn-cell-licenses" role="cell">
        <div className="earn-license-meter-wrap">
          <div className="earn-license-counts">
            <span className="profile-stat-badge sold">{licensesSold} sold</span>
            <span className="profile-stat-badge left">{licensesRemaining} left</span>
          </div>
          <div className="earn-license-bar" aria-hidden="true">
            <div className="earn-license-bar-fill" style={{ width: `${soldRatio}%` }} />
          </div>
        </div>
      </div>

      {/* Recorded Plays & Unit Rates */}
      <div className="earn-list-cell earn-cell-metrics" role="cell">
        <div className="earn-metrics-stack">
          <span className="earn-plays-pill" title={`${plays} public plays`}>
            <Headphones size={11} />
            <span>{plays}</span>
          </span>
          <span className="earn-price-sub">
            ${streamPrice.toFixed(3).replace(/0$/, '')}/m · ${licensePrice.toFixed(0)}
          </span>
        </div>
      </div>

      {/* Release Options Dropdown */}
      <div
        className="earn-list-cell earn-cell-actions"
        role="cell"
        onClick={(e) => e.stopPropagation()}
      >
        {onToggleMenu && (
          <div className="profile-menu-wrap">
            <Tooltip title="Release Options" description="Albums, share, video director, download, or delete">
              <button
                ref={menuTriggerRef}
                type="button"
                className="profile-card-more-btn"
                data-guide="profile-card-menu"
                aria-haspopup="menu"
                aria-expanded={isMenuOpen}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleMenu();
                }}
                aria-label="Release options"
              >
                <MoreHorizontal size={13} />
              </button>
            </Tooltip>

            <Popover
              open={isMenuOpen}
              onClose={() => {
                if (isMenuOpen) onToggleMenu();
              }}
              anchorRef={menuTriggerRef}
              placement="bottom"
              align="end"
              mobileSheet
              sheetTitle={song.title}
              className="profile-menu-dropdown"
              role="menu"
              ariaLabel={`Options for ${song.title}`}
            >
              {onAddToAlbum && (
                <button
                  type="button"
                  role="menuitem"
                  className="profile-menu-item"
                  onClick={() => onAddToAlbum(song)}
                >
                  <Disc3 size={13} />
                  <span>ADD TO ALBUM</span>
                </button>
              )}
              {onShare && (
                <button
                  type="button"
                  role="menuitem"
                  className="profile-menu-item"
                  onClick={() => onShare(song)}
                >
                  <Share2 size={13} />
                  <span>SHARE</span>
                </button>
              )}
              {onDirectVideo && (
                <button
                  type="button"
                  role="menuitem"
                  className="profile-menu-item"
                  onClick={() => onDirectVideo(song)}
                >
                  <Film size={13} />
                  <span>{song.video ? 'VIDEO DIRECTOR ✓' : 'VIDEO DIRECTOR'}</span>
                </button>
              )}
              {onCheckOriginality && (
                <button
                  type="button"
                  role="menuitem"
                  className="profile-menu-item"
                  onClick={() => onCheckOriginality(song)}
                >
                  <ShieldCheck size={13} />
                  <span>CHECK SIMILARITY</span>
                </button>
              )}
              {onDownload && (
                <button
                  type="button"
                  role="menuitem"
                  className="profile-menu-item"
                  onClick={() => onDownload(song)}
                >
                  <Download size={13} />
                  <span>DOWNLOAD</span>
                </button>
              )}
              {onDelete && (
                <>
                  <hr className="profile-menu-divider" />
                  <button
                    type="button"
                    role="menuitem"
                    className="profile-menu-item profile-item-delete"
                    data-guide="profile-delete"
                    onClick={() => onDelete(song.id)}
                  >
                    <Trash2 size={13} />
                    <span>DELETE</span>
                  </button>
                </>
              )}
            </Popover>
          </div>
        )}
      </div>
    </div>
  );
};
