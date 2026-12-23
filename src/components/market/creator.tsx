import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Headphones,
  Music,
  Pause,
  Play,
  Share2,
  UserCheck,
  UserPlus,
  Users,
} from 'lucide-react';
import { CreatorCard } from '@/components/creator/card';
import { sanitizeCreatorNickname } from '@/components/creator/catalog';
import { ShareUrlModal } from '@/components/share/link';
import { ShareModal } from '@/components/share/modal';
import { Timeline } from '@/components/songs/timeline';
import { Pager } from '@/components/ui/pager';
import { Tooltip } from '@/components/ui/tooltip';
import { useCapacity, usePager } from '@/hooks/use-pager';
import type { WalletPairProfile } from '@/hooks/use-profile';
import { useCreatorSocial } from '@/hooks/use-social';
import type { Song } from '@/lib/schema';
import type { MintShareData } from '@/lib/share';
import { useStore } from '@/lib/store';
import { resolvePlayable } from './catalog';
import { resolveCreatorCanonicalAddress, type CreatorGroup } from './groups';

export interface CreatorStudioProps {
  className?: string;
  selectedCreator: string;
  group: CreatorGroup | null;
  directProfile: WalletPairProfile | null;
  groupedSongs: Song[][];
  selected: Readonly<Record<string, string>>;
  readAddress?: string | null;
  isPending: boolean;
  shareData: MintShareData | null;
  onCloseShare: () => void;
  onBack: () => void;
  onPlaySong: (song: Song, contextSongs: Song[], contextId: string) => void;
  onPlayCollection: (songs: Song[], contextId: string) => void;
  onSelectVersion: (family: string, version: Song, versions: Song[], contextId: string) => void;
  onSelectGenre: (genre: string) => void;
  onShare: (song: Song) => void;
  onEditSong?: (song: Song) => void;
}

export const CreatorStudio: React.FC<CreatorStudioProps> = ({
  className = '',
  selectedCreator,
  group,
  directProfile,
  groupedSongs,
  selected,
  readAddress,
  isPending,
  shareData,
  onCloseShare,
  onBack,
  onPlaySong,
  onPlayCollection,
  onSelectVersion,
  onSelectGenre,
  onShare,
  onEditSong,
}) => {
  const [creatorShareOpen, setCreatorShareOpen] = useState(false);
  const tracksRef = useRef<HTMLDivElement>(null);

  const activeSongId = useStore((s) => s.activeSong?.id ?? null);
  const isPlaying = useStore((s) => s.isPlaying);
  const activeContextId = useStore((s) => s.activeContextId);

  const canonicalAddr = useMemo(
    () => resolveCreatorCanonicalAddress(selectedCreator, group, directProfile),
    [selectedCreator, group, directProfile],
  );

  const { stats: social, toggleFollow } = useCreatorSocial(canonicalAddr, readAddress);
  const isFollowingCreator = Boolean(social?.isFollowed);

  const playableSongs = useMemo(
    () => resolvePlayable(groupedSongs, selected),
    [groupedSongs, selected],
  );

  const totalStreams = useMemo(
    () => playableSongs.reduce((acc, s) => acc + (s.plays ?? 0), 0),
    [playableSongs],
  );

  const tracksPerPage = useCapacity(tracksRef, {
    orientation: 'vertical',
    itemHeight: 196,
    gap: 10,
    min: 1,
    max: 6,
  });

  const pager = usePager(groupedSongs, tracksPerPage, selectedCreator);

  const creatorCtx = `creator:${canonicalAddr || selectedCreator}`;
  const isPlayingAll = isPlaying && activeContextId === creatorCtx;

  const isSelfCreator = Boolean(
    readAddress &&
      ((canonicalAddr && canonicalAddr.toLowerCase() === readAddress.toLowerCase()) ||
        group?.addresses.has(readAddress.toLowerCase())),
  );

  const avatar = group?.avatar || directProfile?.avatar?.trim() || null;
  const bio = group?.bio || directProfile?.bio?.trim() || null;
  const banner = group?.banner || directProfile?.banner?.trim() || null;
  const socials =
    (group?.socials && group.socials.length > 0 ? group.socials : directProfile?.socials) || [];
  const isVerifiedCreator = Boolean(group?.isCreator || directProfile?.isCreator);
  const customNickname =
    sanitizeCreatorNickname(
      group?.nicknameKey ? group.label : directProfile?.nickname,
      canonicalAddr,
    ) || sanitizeCreatorNickname(selectedCreator, canonicalAddr);

  const shareSlug = customNickname || canonicalAddr || selectedCreator;

  return (
    <div className={`market-container creator-studio-container ${className}`}>
      {/* Creator Studio Header */}
      <header className="creator-studio-header">
        <div className="creator-studio-top-row">
          <button type="button" className="creator-back-btn" onClick={onBack}>
            <ArrowLeft size={13} />
            <span>MARKET</span>
          </button>

          <div className="creator-studio-actions">
            <Pager
              page={pager.page}
              totalPages={pager.totalPages}
              onPageChange={pager.setPage}
              label="tracks"
            />

            {!isSelfCreator && canonicalAddr && (
              <button
                type="button"
                className={`creator-follow-btn ${isFollowingCreator ? 'is-following' : ''}`}
                onClick={(e) => toggleFollow(e)}
              >
                {isFollowingCreator ? (
                  <>
                    <UserCheck size={13} />
                    <span>FOLLOWING</span>
                  </>
                ) : (
                  <>
                    <UserPlus size={13} />
                    <span>FOLLOW</span>
                  </>
                )}
              </button>
            )}

            {playableSongs.length > 0 && (
              <button
                type="button"
                className={`creator-playall-btn ${isPlayingAll ? 'active' : ''}`}
                onClick={() => onPlayCollection(playableSongs, creatorCtx)}
              >
                {isPlayingAll ? <Pause size={13} /> : <Play size={13} />}
                <span>{isPlayingAll ? 'PAUSE' : 'PLAY ALL'}</span>
              </button>
            )}

            <Tooltip title="Share">
              <button
                type="button"
                className="creator-share-btn"
                onClick={() => setCreatorShareOpen(true)}
                aria-label="Share creator link"
              >
                <Share2 size={13} />
              </button>
            </Tooltip>
          </div>
        </div>

        <CreatorCard
          variant="creator"
          address={canonicalAddr}
          addresses={group?.addresses}
          songs={playableSongs}
          nickname={customNickname}
          avatar={avatar}
          bio={bio}
          banner={banner}
          socials={socials}
          isCreator={isVerifiedCreator}
          statsSlot={
            <div className="creator-studio-stats">
              <Tooltip title="Published tracks">
                <div className="creator-stat-chip">
                  <Music size={10} className="creator-stat-icon" />
                  <span className="creator-stat-value">{playableSongs.length}</span>
                  <span className="creator-stat-label">TRACKS</span>
                </div>
              </Tooltip>
              <Tooltip title="Total streams">
                <div className="creator-stat-chip">
                  <Headphones size={10} className="creator-stat-icon" />
                  <span className="creator-stat-value">{totalStreams}</span>
                  <span className="creator-stat-label">STREAMS</span>
                </div>
              </Tooltip>
              <Tooltip title="Followers">
                <div className="creator-stat-chip">
                  <Users size={10} className="creator-stat-icon" />
                  <span className="creator-stat-value">{social?.followers ?? 0}</span>
                  <span className="creator-stat-label">FOLLOWERS</span>
                </div>
              </Tooltip>
              <Tooltip title="Following">
                <div className="creator-stat-chip">
                  <UserCheck size={10} className="creator-stat-icon" />
                  <span className="creator-stat-value">{social?.following ?? 0}</span>
                  <span className="creator-stat-label">FOLLOWING</span>
                </div>
              </Tooltip>
            </div>
          }
        />
      </header>

      {/* Published Songs Timeline List (Base Waveform + Timed Comments) */}
      <div ref={tracksRef} className="creator-studio-tracks panel">
        {groupedSongs.length === 0 ? (
          <div className="market-empty" data-guide="market.empty">
            <span className="market-empty-title">
              {isPending ? 'LOADING' : 'NO PUBLISHED TRACKS'}
            </span>
          </div>
        ) : (
          pager.items.map((versions) => {
            const family = versions[0].family ?? versions[0].id;
            const song = versions.find((item) => item.id === selected[family]) ?? versions[0];
            const isPlayingThis =
              isPlaying &&
              activeSongId === song.id &&
              (activeContextId ?? 'default') === creatorCtx;

            return (
              <Timeline
                key={family}
                song={song}
                creatorSlug={shareSlug}
                versions={versions}
                isPlayingThis={isPlayingThis}
                onPlayToggle={() => onPlaySong(song, playableSongs, creatorCtx)}
                onSelectVersion={(version) =>
                  onSelectVersion(family, version, versions, creatorCtx)
                }
                onSelectGenre={(genre) => {
                  onBack();
                  onSelectGenre(genre);
                }}
                onShare={onShare}
                onEditSong={onEditSong}
              />
            );
          })
        )}
      </div>

      <ShareModal isOpen={Boolean(shareData)} onClose={onCloseShare} data={shareData} />

      <ShareUrlModal
        isOpen={creatorShareOpen}
        onClose={() => setCreatorShareOpen(false)}
        creator={shareSlug}
      />
    </div>
  );
};
