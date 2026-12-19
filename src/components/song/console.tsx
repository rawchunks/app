import React from 'react';
import { Headphones } from 'lucide-react';
import { Preview as Waveform } from '@/components/wave/preview';
import { Tooltip } from '@/components/ui/tooltip';
import { TransportControls, VolumeControl } from '@/components/playback/controls';
import { CommentPins, LiveCommentBanner } from '@/components/songs/comments';
import { Badges as GenreBadges } from '@/components/songs/tags';
import { Licenses } from '@/components/songs/licenses';
import { LikeButton } from '@/components/songs/like';
import { PlaylistAdder } from '@/components/songs/playlist';
import { Versions } from '@/components/songs/versions';
import type { SongMeta } from '@/lib/api/songs';
import { mmss } from '@/lib/format';
import type { Comment, Song } from '@/lib/schema';
import type { Preview, RepeatMode } from '@/lib/store';

export interface SongConsoleProps {
  song: Song;
  versions: Song[];
  tags: string[];
  songMeta: SongMeta | null;
  comments: readonly Comment[];
  liveTimedComment: Comment | null;
  effectiveDuration: number;
  currentSec: number;
  localRatio: number;
  previewRange: { start: number; end: number } | null;
  isPreviewMode: boolean;
  isPreviewActive: boolean;
  activePreview: Preview | null;
  previewElapsed: number;
  isPlayingThis: boolean;
  isCompactHeight: boolean;
  isMobileViewport: boolean;
  shuffle: boolean;
  repeatMode: RepeatMode;
  volume: number;
  muted: boolean;
  onSelectVersion: (version: Song) => void;
  onWaveformSeek: (ratio: number) => void;
  onHoverComment: (comment: Comment | null, leavingId?: string) => void;
  onSelectComment: (comment: Comment) => void;
  onJump: (sec: number) => void;
  onPlayToggle: () => void;
  onOpenPreview: () => void;
  onShare: (song: Song) => void;
  onEditSong?: (song: Song) => void;
}

export const SongConsole: React.FC<SongConsoleProps> = ({
  song,
  versions,
  tags,
  songMeta,
  comments,
  liveTimedComment,
  effectiveDuration,
  currentSec,
  localRatio,
  previewRange,
  isPreviewMode,
  isPreviewActive,
  activePreview,
  previewElapsed,
  isPlayingThis,
  isCompactHeight,
  isMobileViewport,
  shuffle,
  repeatMode,
  volume,
  muted,
  onSelectVersion,
  onWaveformSeek,
  onHoverComment,
  onSelectComment,
  onJump,
  onPlayToggle,
  onOpenPreview,
  onShare,
  onEditSong,
}) => (
  <article
    className={`creator-timeline-card song-console ${isPlayingThis ? 'is-playing' : ''}`}
    data-guide-entity={song.id}
  >
    <div
      className={`timeline-waveform-stage ${comments.length === 0 && !liveTimedComment ? 'is-compact-wave' : ''}`}
    >
      <Waveform
        audioUrl={song.url}
        songId={song.id}
        timelineDuration={effectiveDuration}
        interactive={false}
        showSelection={false}
        previewRange={previewRange}
        height={isCompactHeight ? 32 : 42}
        progress={localRatio}
        onSeek={onWaveformSeek}
        className="timeline-base-waveform"
      />

      {comments.length > 0 && (
        <CommentPins
          comments={comments}
          duration={effectiveDuration}
          highlightedId={liveTimedComment?.id}
          onHover={onHoverComment}
          onSelect={onSelectComment}
        />
      )}

      <LiveCommentBanner comment={liveTimedComment} onJump={onJump} />
    </div>

    <div className="song-console-bar">
      <div className="song-console-identity">
        <div className="song-console-title-row">
          <h1 className="song-console-title" title={song.title}>
            {song.title}
          </h1>
          {versions.length > 1 && (
            <Versions songs={versions} selected={song.id} onSelect={onSelectVersion} />
          )}
        </div>

        <div className="song-console-meta">
          {typeof song.plays === 'number' && song.plays > 0 && (
            <span className="timeline-stat-pill">
              <Headphones size={10} />
              <span>{song.plays}</span>
            </span>
          )}
          {typeof song.plays === 'number' &&
          song.plays > 0 &&
          (songMeta?.bpm || songMeta?.keyScale) ? (
            <span className="song-meta-dot" aria-hidden="true">
              ·
            </span>
          ) : null}
          {songMeta?.bpm ? <span className="timeline-stat-pill">{songMeta.bpm} BPM</span> : null}
          {songMeta?.bpm && songMeta?.keyScale ? (
            <span className="song-meta-dot" aria-hidden="true">
              ·
            </span>
          ) : null}
          {songMeta?.keyScale ? (
            <span className="timeline-stat-pill">{songMeta.keyScale}</span>
          ) : null}
          {tags.length > 0 && <GenreBadges genres={tags} isMobile={isMobileViewport} />}
        </div>
      </div>

      <div className="song-console-transport">
        <TransportControls
          variant="song"
          isPlaying={isPlayingThis}
          shuffle={shuffle}
          repeatMode={repeatMode}
          onPlayToggle={onPlayToggle}
        />

        <span className="song-console-time">
          {isPreviewMode && activePreview
            ? `${mmss(isPreviewActive ? previewElapsed : 0)} / ${mmss(activePreview.duration)}`
            : `${mmss(currentSec)} / ${mmss(effectiveDuration)}`}
        </span>

        {isPreviewMode && (
          <Tooltip title="Preview" description="Listen to the full song" position="top">
            <button
              type="button"
              className="preview-pill"
              onClick={onOpenPreview}
              aria-label="Preview — listen to the full song"
            >
              <span className="preview-pill-dot" aria-hidden="true" />
              <span>PREVIEW</span>
            </button>
          </Tooltip>
        )}
      </div>

      <div className="song-console-actions">
        <LikeButton songId={song.id} likesCount={song.likes} showCount />
        <PlaylistAdder song={song} onShare={onShare} />
        <Licenses key={song.id} song={song} onEditSong={onEditSong} placement="market" compact />
        <VolumeControl variant="song" volume={volume} muted={muted} />
      </div>
    </div>
  </article>
);
