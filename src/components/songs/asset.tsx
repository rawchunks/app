import React, { useRef } from 'react';
import {
  Disc3,
  Download,
  ExternalLink,
  Film,
  Headphones,
  MoreHorizontal,
  Pause,
  Play,
  Share2,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import { Tooltip } from '@/components/ui/tooltip';
import { Popover } from '@/components/ui/popover';
import type { RowGestures } from '@/hooks/use-select';
import { Cover } from './cover';
import { resolveNetworkName, resolveTxUrl } from './creator';
import { Badges as GenreBadges } from './tags';
import { useLicense, type LiveSongLicenseMetrics } from '@/hooks/use-license';
import { classifyNetwork as classifySongNetwork, getNetworkLogo } from '@/lib/chain/registry';
import type { NetworkFilter } from '@/lib/earnings';
import { usd as formatUsd } from '@/lib/format';
import { navigateToSong } from '@/lib/routes';
import type { Song, SongEarningsItem } from '@/lib/schema';

export interface AssetProps {
  song: Song;
  creatorHandle?: string | null;
  versionNumber?: number | null;
  earning?: SongEarningsItem;
  liveLicense?: LiveSongLicenseMetrics | null;
  networkFilter?: NetworkFilter;
  albumTitle: string | null;
  albumCover: string | null;
  isSelected?: boolean;
  onSelectRow?: () => void;
  selectionMode?: boolean;
  isChecked?: boolean;
  onToggleSelect?: (shiftKey?: boolean) => void;
  rowGestures?: RowGestures;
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

export const Asset: React.FC<AssetProps> = ({
  song,
  creatorHandle,
  versionNumber = null,
  earning,
  liveLicense: providedLicense,
  networkFilter = 'all',
  albumTitle,
  albumCover,
  isSelected = false,
  onSelectRow,
  selectionMode = false,
  isChecked = false,
  onToggleSelect,
  rowGestures,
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
  const useSelfLicense = providedLicense === undefined;
  const { data: fetchedLicense, sold: fetchedSold } = useLicense(
    song,
    undefined,
    useSelfLicense,
    useSelfLicense,
  );

  const liveSold = providedLicense !== undefined ? providedLicense?.sold : fetchedSold;
  const liveRemaining =
    providedLicense !== undefined
      ? providedLicense?.remaining
      : fetchedLicense?.remaining !== undefined
        ? Number(fetchedLicense.remaining)
        : undefined;
  const liveMinted = providedLicense !== undefined ? providedLicense?.minted : undefined;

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
    liveRemaining !== undefined
      ? liveRemaining
      : earning?.licensesRemaining !== undefined
        ? earning.licensesRemaining
        : (song.licenses ?? 0);
  const licensesMinted = Math.max(
    earning?.licensesMinted ?? 0,
    liveMinted ?? 0,
    song.licenses ?? 0,
    licensesSold + licensesRemaining,
  );

  const licensePrice =
    earning?.licensePriceUsd ?? providedLicense?.priceUsd ?? song.license_price ?? 0;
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

  const soldRatio =
    licensesMinted > 0 ? Math.min(100, Math.round((licensesSold / licensesMinted) * 100)) : 0;
  const songGenres = [
    ...(Array.isArray(song.genres) ? song.genres : []),
    ...(Array.isArray(earning?.genres) ? earning.genres : []),
  ];

  return (
    <div
      data-guide-entity={song.id}
      className={`earn-list-row ${isSelected ? 'selected' : ''} ${isPlayingThis ? 'playing' : ''} ${isChecked ? 'is-multi-selected' : ''}`.trim()}
      role="row"
      aria-selected={isSelected || isChecked ? 'true' : undefined}
      onClick={(e) => {
        if (e.target instanceof Node && !e.currentTarget.contains(e.target)) return;
        if (rowGestures?.consumeLongPress()) return;
        if (selectionMode) {
          onToggleSelect?.(e.shiftKey);
          return;
        }
        onSelectRow?.();
      }}
      onContextMenu={rowGestures?.onContextMenu}
      onPointerDown={rowGestures?.onPointerDown}
      onPointerMove={rowGestures?.onPointerMove}
      onPointerUp={rowGestures?.onPointerUp}
      onPointerCancel={rowGestures?.onPointerCancel}
    >
      <div className="earn-list-cell earn-cell-track" role="cell">
        {selectionMode && (
          <Checkbox
            checked={isChecked}
            ariaLabel={`Select ${song.title}`}
            onClick={(e) => {
              e.stopPropagation();
              e.preventDefault();
              onToggleSelect?.(e.shiftKey);
            }}
          />
        )}

        <button
          type="button"
          className={`finder-list-thumb-btn ${isPlayingThis ? 'active' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            onPlayToggle();
          }}
          aria-label={isPlayingThis ? `Pause ${song.title}` : `Play ${song.title}`}
        >
          <Cover
            image={song.image}
            albumCover={albumCover}
            alt={song.title}
            className="finder-list-thumb"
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
                if (selectionMode) {
                  onToggleSelect?.(e.shiftKey);
                  return;
                }
                onSelectRow?.();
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
                  if (selectionMode) {
                    onToggleSelect?.(e.shiftKey);
                    return;
                  }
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
