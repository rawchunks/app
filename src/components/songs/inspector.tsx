import React, { useRef, useState } from 'react';
import {
  Disc3,
  Download,
  ExternalLink,
  Film,
  GitFork,
  Globe,
  ListStart,
  Loader2,
  Lock,
  Mic2,
  Pause,
  Pencil,
  Play,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Trash2,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { useCardGuide } from '@/components/guide/owners';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { Cover } from './cover';
import { Versions } from './versions';
import { Licenses } from './licenses';
import { Badges as GenreBadges } from './tags';
import type { DraftProps } from './draft';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { useCheck } from '@/hooks/use-check';
import { findVoiceForSong, isVoiceEligible, openVoiceInStudio } from '@/hooks/use-studio';
import { useVoices, voiceReady } from '@/hooks/use-voices';
import { UnpaidError } from '@/lib/api/stream';
import { sanitizeError, saveSongVoice } from '@/lib/api/voices';
import { openGate } from '@/lib/gate';
import { duration as formatDuration } from '@/lib/format';
import { normalizeTags } from '@/lib/songs/meta';
import { navigateToSong } from '@/lib/routes';
import { store } from '@/lib/store';

export type InspectorProps = DraftProps;

export const Inspector: React.FC<InspectorProps> = ({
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
  const { userAddress, readAddress, addresses } = useSelectedUserAddress();
  const activeAddrRef = useRef(userAddress || readAddress);
  activeAddrRef.current = userAddress || readAddress;
  const { voices, remember: rememberVoice, refresh: refreshVoices } = useVoices(readAddress);
  const [savingVoice, setSavingVoice] = useState(false);

  const voiceEligible = !isRemixLicensed && isVoiceEligible(song, addresses);
  const savedVoice = voiceEligible ? findVoiceForSong(voices, song.id) : undefined;
  const isVoiceReady = Boolean(
    savedVoice && (voiceReady(savedVoice, 'instant') || voiceReady(savedVoice, 'trained')),
  );
  const isVoiceIsolating =
    savingVoice || Boolean(savedVoice && !isVoiceReady && savedVoice.status !== 'error');

  const handleSongVoice = async (retry = false): Promise<void> => {
    if (!voiceEligible || isVoiceIsolating) return;
    if (isVoiceReady && savedVoice) {
      openVoiceInStudio(savedVoice.id);
      return;
    }
    if (!activeAddrRef.current) {
      const ok = await openGate({ steps: ['login', 'terms'] });
      if (!ok) return;
    }
    const addr = activeAddrRef.current;
    if (!addr) return;
    setSavingVoice(true);
    try {
      const res = await saveSongVoice({ songId: song.id, creator: addr, name: song.title });
      const saved = rememberVoice(res.voice);
      void refreshVoices();
      if (voiceReady(saved, 'instant') || voiceReady(saved, 'trained')) {
        toast.success(`Voice saved to library: ${saved.name}`);
      } else {
        toast.info('Saving voice to library…');
      }
    } catch (err) {
      if (err instanceof UnpaidError && !retry) {
        setSavingVoice(false);
        const funded = await openGate({
          steps: ['terms', 'funding'],
          reason: 'Out of credits. Add credits to continue.',
        });
        if (funded) await handleSongVoice(true);
        return;
      }
      toast.error(sanitizeError(err, 'Could not save voice.'));
    } finally {
      setSavingVoice(false);
    }
  };

  useCardGuide(song.id, versions.length, 'profile:inspector');

  const tags = normalizeTags([
    ...(Array.isArray(song.genres) ? song.genres : []),
    ...(Array.isArray(song.tags) ? song.tags : []),
  ]);
  const isRemix = Boolean(isRemixLicensed || song.is_remix || song.source);

  const footerRow = (
    <>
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
    </>
  );

  return (
    <div className="finder-inspector-card" data-guide-entity={song.id}>
      <div className="finder-inspector-hero">
        <button
          type="button"
          data-guide="card.stream"
          className={`finder-inspector-cover-btn ${isPlayingThis ? 'playing' : ''}`}
          onClick={onPlayToggle}
          aria-label={isPlayingThis ? `Pause ${song.title}` : `Play ${song.title}`}
        >
          <Cover
            image={song.image}
            albumCover={albumCover}
            alt={song.title}
            className="finder-inspector-cover"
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

      {versions.length > 1 && (
        <div className="finder-inspector-versions">
          <span className="finder-inspector-versions-label">VERSIONS</span>
          <Versions songs={versions} selected={song.id} onSelect={onSelectVersion} />
        </div>
      )}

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

        {(voiceEligible || (!isRemixLicensed && checksEnabled && onCheckOriginality)) && (
          <div className="finder-inspector-terms-actions">
            {voiceEligible && (
              <Tooltip
                title={
                  isVoiceIsolating
                    ? 'Isolating voice'
                    : isVoiceReady
                      ? 'Voice in library'
                      : 'Save voice to library'
                }
                description={
                  isVoiceIsolating
                    ? 'Preparing vocal profile'
                    : isVoiceReady
                      ? 'Use this voice in Studio'
                      : 'Extract vocals to My Voices (0 CR)'
                }
              >
                <button
                  type="button"
                  className={`finder-inspector-voice-btn ${
                    isVoiceIsolating ? 'is-isolating' : isVoiceReady ? 'is-ready' : ''
                  }`.trim()}
                  disabled={isVoiceIsolating}
                  onClick={() => void handleSongVoice()}
                  aria-label={isVoiceReady ? 'Voice in library' : 'Save voice to library'}
                >
                  {isVoiceIsolating ? (
                    <Loader2 size={12} className="song-spin" />
                  ) : (
                    <Mic2 size={12} />
                  )}
                </button>
              </Tooltip>
            )}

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
        )}
      </div>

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
            <Button variant="ghost" size="xs" onClick={() => store.playNext(song)}>
              <ListStart size={12} />
              <span>PLAY NEXT</span>
            </Button>
            {onDownload && (
              <Button variant="ghost" size="xs" onClick={() => onDownload(song)}>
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
              <Button variant="secondary" size="xs" onClick={() => onDirectVideo(song)}>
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

          {footerRow}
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

          {footerRow}
        </div>
      )}
    </div>
  );
};
