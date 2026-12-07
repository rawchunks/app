import React, { useEffect, useState } from 'react';
import { Headphones, Pause, Play } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { Versions } from './versions';
import { resolveNetworkName, resolveTxUrl } from './creator';
import { store } from '@/lib/store';
import { NETWORK_LOGOS, networkLogo } from '@/lib/chain/registry';
import { duration as formatDuration } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { Song } from '@/lib/schema';

export interface CoverProps {
  image?: string | null;
  albumCover?: string | null;
  alt: string;
  className?: string;
  fallbackClassName?: string;
  loading?: 'lazy' | 'eager';
  decoding?: 'async' | 'sync' | 'auto';
  renderFallback?: () => React.ReactNode;
}

export const Cover: React.FC<CoverProps> = ({
  image,
  albumCover,
  alt,
  className,
  fallbackClassName = 'fallback',
  loading = 'lazy',
  decoding = 'async',
  renderFallback,
}) => {
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
  }, [image, albumCover]);

  const resolvedSrc =
    !imgError && image && image.trim() !== ''
      ? image
      : !imgError && albumCover && albumCover.trim() !== ''
        ? albumCover
        : null;

  if (resolvedSrc) {
    return (
      <img
        src={resolvedSrc}
        alt={alt}
        className={className}
        loading={loading}
        decoding={decoding}
        onError={() => setImgError(true)}
      />
    );
  }

  if (renderFallback) {
    return <>{renderFallback()}</>;
  }

  return (
    <img
      src="/branding/mark.svg"
      alt={alt}
      className={cn(className, fallbackClassName)}
      loading={loading}
      decoding={decoding}
    />
  );
};

export interface CoverArtProps {
  image?: string;
  albumCover?: string | null;
  title: string;
  isPlayingThis: boolean;
  onPlayToggle: () => void;
  versions?: Song[];
  selectedId?: string;
  onSelectVersion?: (song: Song) => void;
  network?: string;
  txHash?: string;
  txUrl?: string;
  duration?: number;
  plays?: number;
  topRightActions?: React.ReactNode;
}

export const CoverArt: React.FC<CoverArtProps> = ({
  image,
  albumCover,
  title,
  isPlayingThis,
  onPlayToggle,
  versions,
  selectedId,
  onSelectVersion,
  network,
  txHash,
  txUrl,
  duration,
  plays,
  topRightActions,
}) => {
  const netLogo = network ? NETWORK_LOGOS[network] || networkLogo(network) : null;
  const netName = resolveNetworkName(network);
  const finalTxUrl = resolveTxUrl(network, txHash, txUrl);

  const displayDuration =
    duration && duration > 0
      ? duration
      : isPlayingThis && store.getState().duration > 0
        ? store.getState().duration
        : undefined;

  return (
    <div className="market-card-media" data-guide="market-card-play">
      <Cover
        image={image}
        albumCover={albumCover}
        alt={title}
        className="market-card-cover-img"
        renderFallback={() => (
          <div className="market-card-fallback-art">
            <img src="/branding/mark.svg" alt="Rawchunks" className="market-card-fallback-logo" />
          </div>
        )}
      />

      {typeof plays === 'number' && plays > 0 && (
        <Tooltip title={`${plays} stream${plays === 1 ? '' : 's'}`}>
          <div className="market-card-plays-badge">
            <Headphones size={12} />
            <span>{plays >= 1000 ? `${(plays / 1000).toFixed(1)}k` : plays}</span>
          </div>
        </Tooltip>
      )}

      {(netLogo || topRightActions) && (
        <div className="market-card-media-badge-right">
          {netLogo && (
            <Tooltip
              title={netName || 'Network'}
              description={finalTxUrl ? 'View publication record' : 'Published track'}
            >
              {finalTxUrl ? (
                <a
                  href={finalTxUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="market-media-net-link"
                  onClick={(e) => e.stopPropagation()}
                  aria-label={`View publication record on ${netName || 'Explorer'}`}
                >
                  <img src={netLogo} alt={netName || 'Network'} className="market-card-media-net-logo" />
                </a>
              ) : (
                <span className="market-media-net-badge">
                  <img src={netLogo} alt={netName || 'Network'} className="market-card-media-net-logo" />
                </span>
              )}
            </Tooltip>
          )}
          {topRightActions}
        </div>
      )}

      <div className={`market-card-play-overlay ${isPlayingThis ? 'is-playing' : ''}`}>
        <Tooltip
          title={isPlayingThis ? 'Pause' : 'Stream'}
          description={isPlayingThis ? 'Pause streaming audio' : 'Stream track'}
        >
          <button
            type="button"
            data-guide="card.stream"
            className={`market-overlay-play-btn ${isPlayingThis ? 'active' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              onPlayToggle();
            }}
            aria-label={isPlayingThis ? 'Pause' : 'Stream'}
          >
            {isPlayingThis ? <Pause size={15} /> : <Play size={15} className="market-play-icon-offset" />}
          </button>
        </Tooltip>
      </div>

      {versions && versions.length > 1 && selectedId && onSelectVersion && (
        <div className="market-card-versions-badge" onClick={(e) => e.stopPropagation()}>
          <Versions songs={versions} selected={selectedId} onSelect={onSelectVersion} />
        </div>
      )}

      {displayDuration !== undefined && displayDuration > 0 && (
        <div
          data-guide="card.version-status"
          tabIndex={-1}
          aria-label="Song version"
          className="market-card-duration-badge"
        >
          {formatDuration(displayDuration)}
        </div>
      )}
    </div>
  );
};
