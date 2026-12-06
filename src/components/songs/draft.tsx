import { useGuideOwner } from '../guide/owners';
import React from 'react';
import {
  Play,
  Pause,
  Disc3,
  Pencil,
  Download,
  Trash2,
  Upload,
  Sliders,
  Lock,
  Globe,
  ChevronRight,
  GitFork,
  Film,
  ListStart,
  Share2,
  ExternalLink,
  ShieldCheck,
  ShieldAlert,
  Loader2,
} from 'lucide-react';
import { store } from '../../lib/store';
import { Button } from '../button';
import { Badge } from '../badge';
import { Tooltip } from '../daw/tooltip';
import { Versions } from './versions';
import { Licenses } from './licenses';
import {
  normalizeTags,
  formatDuration,
} from './card';
import { GenreBadges } from '../dashboard/genres';
import { navigateToSong } from '../../lib/routes';
import { useCheck } from '../../hooks/use-check';
import type { Song } from '../../lib/schema';

export interface DraftProps {
  song: Song;
  versions: Song[];
  albumTitle: string | null;
  albumCover: string | null;
  trackIndex?: number | null;
  isSelected?: boolean;
  isPublished?: boolean;
  onSelectRow?: (song: Song) => void;
  isPlayingThis: boolean;
  onPlayToggle: () => void;
  onSelectVersion: (version: Song) => void;
  onAddToAlbum?: (song: Song) => void;
  onEditDetails?: (song: Song) => void;
  onEditInStudio?: (song: Song) => void;
  onDirectVideo?: (song: Song) => void;
  onDownload?: (song: Song) => void;
  onShare?: (song: Song) => void;
  onDelete?: (id: string) => void;
  onPublishClick?: (song: Song) => void;
  onCheckOriginality?: (song: Song) => void;
  publicPending?: boolean;
  isRemixLicensed?: boolean;
  creatorHandle?: string | null;
}

/**
 * Compact Columns track row for Workspace Stage 01 (Col 2).
 */
export const Draft: React.FC<DraftProps> = ({
  song,
  versions,
  albumCover,
  trackIndex = null,
  isSelected = false,
  isPublished = false,
  onSelectRow,
  isPlayingThis,
  onPlayToggle,
  isRemixLicensed = false,
}) => {
  const coverSrc =
    song.image && song.image.trim() !== ''
      ? song.image
      : albumCover && albumCover.trim() !== ''
        ? albumCover
        : '/branding/mark.svg';
  const isFallbackCover = coverSrc === '/branding/mark.svg';
  const isRemix = Boolean(isRemixLicensed || song.is_remix || song.source);

  return (
    <div
      className={`finder-col-item ${isSelected ? 'selected' : ''} ${isPlayingThis ? 'playing' : ''}`}
      onClick={() => onSelectRow?.(song)}
      role="button"
      tabIndex={0}
      aria-current={isSelected ? 'true' : undefined}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelectRow?.(song);
        }
      }}
    >
      {trackIndex !== null && (
        <span className="finder-col-track-num">
          {String(trackIndex).padStart(2, '0')}
        </span>
      )}

      <button
        type="button"
        className={`finder-col-thumb-btn ${isPlayingThis ? 'active' : ''}`}
        onClick={(e) => {
          e.stopPropagation();
          onPlayToggle();
        }}
        aria-label={isPlayingThis ? `Pause ${song.title}` : `Play ${song.title}`}
      >
        <img
          src={coverSrc}
          alt={song.title}
          className={`finder-col-thumb ${isFallbackCover ? 'fallback' : ''}`}
          loading="lazy"
        />
        <span className="finder-col-thumb-play" aria-hidden="true">
          {isPlayingThis ? <Pause size={11} /> : <Play size={11} />}
        </span>
      </button>

      <div className="finder-col-row-main">
        <span className="finder-col-title" title={song.title}>
          {song.title}
        </span>
        <span className="finder-col-sub">
          {formatDuration(song.duration)}
        </span>
      </div>

      {isPublished && (
        <span className="finder-col-live-pill">LIVE</span>
      )}

      {!isPublished && isRemix && (
        <span className="finder-col-remix-pill">
          {isRemixLicensed ? 'LIC' : 'RMX'}
        </span>
      )}

      {versions.length > 1 && (
        <span className="finder-col-versions-pill" title={`${versions.length} versions`}>
          v{versions.length}
        </span>
      )}

      <ChevronRight size={12} className="finder-col-chevron" />
    </div>
  );
};

/**
 * Compact Inspector for Workspace Col 3 (Desktop 720p <= 346px) & Mobile Inspector Modal.
 * Provides flat direct actions with zero dropdown burying and full Guide support.
 */
export const DraftInspector: React.FC<DraftProps> = ({
  song,
  versions,
  albumTitle,
  albumCover,
  isPublished = false,
  isPlayingThis,
  onPlayToggle,
  onSelectVersion,
  onAddToAlbum,
  onEditDetails,
  onEditInStudio,
  onDirectVideo,
  onDownload,
  onShare,
  onDelete,
  onPublishClick,
  onCheckOriginality,
  publicPending = false,
  isRemixLicensed = false,
  creatorHandle,
}) => {
  const {
    check,
    isChecking,
    isEnabled: checksEnabled,
  } = useCheck(song.id, !isRemixLicensed, song.creator);
  useGuideOwner({
    id: 'card',
    scope: `profile:inspector:${song.id}`,
    handles: (step) => ['K5', 'K7', 'M4'].includes(step.id),
    prepare: ({ step, bind }) => {
      const id = bind('song', song.id);
      if (id !== song.id) return;
      if (step.id === 'K5' && (!versions || versions.length < 2)) {
        return {
          target: 'card.version-status',
          entity: song.id,
          description: 'This track has one version.',
        };
      }
      return {
        entity: song.id,
        focus: step.id === 'K5' ? '[aria-pressed="true"]' : undefined,
      };
    },
  });

  const tags = normalizeTags([
    ...(Array.isArray(song.genres) ? song.genres : []),
    ...(Array.isArray(song.tags) ? song.tags : []),
  ]);
  const coverSrc =
    song.image && song.image.trim() !== ''
      ? song.image
      : albumCover && albumCover.trim() !== ''
        ? albumCover
        : '/branding/mark.svg';
  const isFallbackCover = coverSrc === '/branding/mark.svg';
  const isRemix = Boolean(isRemixLicensed || song.is_remix || song.source);

  return (
    <div className="finder-inspector-card" data-guide-entity={song.id}>
      {/* Compact Hero Header */}
      <div className="finder-inspector-hero">
        <button
          type="button"
          data-guide="card.stream"
          className={`finder-inspector-cover-btn ${isPlayingThis ? 'playing' : ''}`}
          onClick={onPlayToggle}
          aria-label={isPlayingThis ? `Pause ${song.title}` : `Play ${song.title}`}
        >
          <img
            src={coverSrc}
            alt={song.title}
            className={`finder-inspector-cover ${isFallbackCover ? 'fallback' : ''}`}
          />
          <span className="finder-inspector-cover-overlay" aria-hidden="true">
            {isPlayingThis ? <Pause size={18} /> : <Play size={18} />}
          </span>
        </button>

        <div className="finder-inspector-meta">
          <div className="finder-inspector-title-row">
            <Tooltip title={song.title} style={{ minWidth: 0, flex: '1 1 auto' }}>
              <span className="finder-inspector-title">{song.title}</span>
            </Tooltip>
          </div>

          <div className="finder-inspector-status-row">
            {isPublished ? (
              <Badge variant="primary">
                <Globe size={9} />
                <span>LIVE</span>
              </Badge>
            ) : isRemixLicensed ? (
              <Badge variant="secondary">
                <GitFork size={9} />
                <span>LICENSED</span>
              </Badge>
            ) : isRemix ? (
              <Badge variant="secondary">
                <GitFork size={9} />
                <span>REMIX</span>
              </Badge>
            ) : (
              <Badge variant="muted">
                <Lock size={9} />
                <span>DRAFT</span>
              </Badge>
            )}

            <span className="finder-inspector-duration" data-guide="card.version-status">
              {formatDuration(song.duration)}
            </span>

            {onAddToAlbum && !isRemixLicensed ? (
              <button
                type="button"
                className="finder-inspector-album-chip"
                onClick={() => onAddToAlbum(song)}
                title={albumTitle ? `Albums: ${albumTitle}` : 'Add to Album'}
              >
                <Disc3 size={10} />
                <span>{albumTitle || 'SINGLE'}</span>
              </button>
            ) : (
              albumTitle && (
                <span className="finder-inspector-album-chip static">
                  <Disc3 size={10} />
                  <span>{albumTitle}</span>
                </span>
              )
            )}
          </div>

          {tags.length > 0 && (
            <div className="finder-inspector-tags">
              <GenreBadges genres={tags} />
            </div>
          )}
        </div>
      </div>

      {/* Versions Strip (when multi-version) */}
      {versions.length > 1 && (
        <div className="finder-inspector-versions">
          <span className="finder-inspector-versions-label">VERSIONS</span>
          <Versions songs={versions} selected={song.id} onSelect={onSelectVersion} />
        </div>
      )}

      {/* Compact Terms / Lineage Strip */}
      <div className="finder-inspector-terms">
        <span className="finder-inspector-terms-list">
          {isRemixLicensed ? (
            <span>LICENSED</span>
          ) : (
            <>
              <span>${Number(song.stream_price || 0).toFixed(3).replace(/0$/, '')}/MIN</span>
              {!isRemix && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>${Number(song.license_price || 0).toFixed(0)} LIC</span>
                  <span aria-hidden="true">·</span>
                  <span>{song.licenses} QTY</span>
                </>
              )}
            </>
          )}
        </span>

        {!isRemixLicensed && checksEnabled && onCheckOriginality && (
          <Tooltip
            title={
              isChecking
                ? 'Checking Similarity'
                : check?.status === 'ready'
                  ? check.risk === 'clear'
                    ? 'Similarity Clear'
                    : 'Similarity Match'
                  : 'Check Similarity'
            }
            description={
              isChecking
                ? 'Scanning commercial catalog…'
                : check?.status === 'ready'
                  ? check.risk === 'clear'
                    ? 'No matches found · View report'
                    : `${check.matches.length} ${check.matches.length === 1 ? 'match' : 'matches'} · Compare & inspect`
                  : 'Compare against commercial releases'
            }
          >
            <button
              type="button"
              className={`finder-inspector-check-trigger ${
                isChecking
                  ? 'is-checking'
                  : check?.status === 'ready'
                    ? `is-${check.risk ?? 'clear'}`
                    : ''
              }`.trim()}
              onClick={() => onCheckOriginality(song)}
              aria-label="Check Similarity"
            >
              {isChecking ? (
                <Loader2 size={12} className="song-spin" />
              ) : check?.status === 'ready' && check.risk !== 'clear' ? (
                <>
                  <ShieldAlert size={11} />
                  <span>
                    {check.score != null
                      ? `${Math.round(check.score)}%`
                      : `${check.matches.length || 1}`}
                  </span>
                </>
              ) : (
                <ShieldCheck size={12} />
              )}
            </button>
          </Tooltip>
        )}
      </div>

      {/* Flat Direct Actions */}
      {isRemixLicensed ? (
        <div className="finder-inspector-actions">
          <div className="finder-inspector-license-action">
            <Licenses
              key={song.id}
              song={song}
              placement="profile"
              onEditSong={onEditInStudio}
              compact
              remixLabel="Remix it"
            />
          </div>
          <div className="finder-inspector-grid">
            <Button
              variant="ghost"
              size="xs"
              onClick={() => store.playNext(song)}
            >
              <ListStart size={12} />
              <span>PLAY NEXT</span>
            </Button>
            {onDownload && (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => onDownload(song)}
              >
                <Download size={12} />
                <span>DOWNLOAD</span>
              </Button>
            )}
          </div>
        </div>
      ) : isPublished ? (
        <div className="finder-inspector-actions">
          <div className="finder-inspector-primary-row">
            <Button
              variant="primary"
              size="xs"
              onClick={() =>
                navigateToSong(creatorHandle?.trim() || song.creator, song.title, song.id)
              }
            >
              <ExternalLink size={12} />
              <span>OPEN PAGE</span>
            </Button>
            {onDirectVideo && (
              <Button
                variant="secondary"
                size="xs"
                onClick={() => onDirectVideo(song)}
              >
                <Film size={12} />
                <span>{song.video ? 'VIDEO ✓' : 'VIDEO'}</span>
              </Button>
            )}
          </div>

          <div className="finder-inspector-grid">
            {onAddToAlbum && (
              <Button variant="ghost" size="xs" onClick={() => onAddToAlbum(song)}>
                <Disc3 size={12} />
                <span>ALBUMS</span>
              </Button>
            )}
            {onShare && (
              <Button variant="ghost" size="xs" onClick={() => onShare(song)}>
                <Share2 size={12} />
                <span>SHARE</span>
              </Button>
            )}
            {onEditInStudio && (
              <Button
                variant="ghost"
                size="xs"
                data-guide="card.editor-item"
                onClick={() => onEditInStudio(song)}
              >
                <Pencil size={12} />
                <span>AUDIO EDITOR</span>
              </Button>
            )}
            {onDownload && (
              <Button variant="ghost" size="xs" onClick={() => onDownload(song)}>
                <Download size={12} />
                <span>DOWNLOAD</span>
              </Button>
            )}
          </div>

          <hr className="profile-menu-divider" />

          <div className="finder-inspector-grid">
            <Button variant="ghost" size="xs" onClick={() => store.playNext(song)}>
              <ListStart size={12} />
              <span>PLAY NEXT</span>
            </Button>
            {onDelete && (
              <Button variant="danger" size="xs" onClick={() => onDelete(song.id)}>
                <Trash2 size={12} />
                <span>DELETE</span>
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="finder-inspector-actions">
          <div className="finder-inspector-primary-row">
            {onPublishClick && (
              <Button
                variant="primary"
                size="xs"
                data-guide="profile-card-publish"
                onClick={() => onPublishClick(song)}
                disabled={Boolean(publicPending)}
              >
                <Upload size={12} />
                <span>{isRemix ? 'Publish your Remix' : 'PUBLISH'}</span>
              </Button>
            )}
            {onEditInStudio && (
              <Button
                variant="secondary"
                size="xs"
                data-guide="card.editor-item"
                onClick={() => onEditInStudio(song)}
              >
                <Pencil size={12} />
                <span>{isRemix ? 'Edit your Remix' : 'AUDIO EDITOR'}</span>
              </Button>
            )}
          </div>

          <div className="finder-inspector-grid">
            {onDirectVideo && (
              <Button variant="ghost" size="xs" onClick={() => onDirectVideo(song)}>
                <Film size={12} />
                <span>{song.video ? 'VIDEO ✓' : 'VIDEO DIRECTOR'}</span>
              </Button>
            )}
            {onEditDetails && (
              <Button
                variant="ghost"
                size="xs"
                data-guide="card.details-item"
                onClick={() => onEditDetails(song)}
              >
                <Sliders size={12} />
                <span>SONG DETAILS</span>
              </Button>
            )}
            {onAddToAlbum && (
              <Button variant="ghost" size="xs" onClick={() => onAddToAlbum(song)}>
                <Disc3 size={12} />
                <span>ADD TO ALBUM</span>
              </Button>
            )}
            {onDownload && (
              <Button variant="ghost" size="xs" onClick={() => onDownload(song)}>
                <Download size={12} />
                <span>DOWNLOAD</span>
              </Button>
            )}
          </div>

          <hr className="profile-menu-divider" />

          <div className="finder-inspector-grid">
            <Button variant="ghost" size="xs" onClick={() => store.playNext(song)}>
              <ListStart size={12} />
              <span>PLAY NEXT</span>
            </Button>
            {onDelete && (
              <Button variant="danger" size="xs" onClick={() => onDelete(song.id)}>
                <Trash2 size={12} />
                <span>DELETE</span>
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
