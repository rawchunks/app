import React from 'react';
import { Heart } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { useSelectedUserAddress } from '../../hooks/use-address';
import { useLikes } from '../../hooks/use-social';

export interface Props {
  songId: string;
  likesCount?: number;
  showCount?: boolean;
  className?: string;
}

export const LikeButton: React.FC<Props> = ({
  songId,
  likesCount = 0,
  showCount = false,
  className = '',
}) => {
  const { readAddress } = useSelectedUserAddress();
  const { isLiked, toggleLike } = useLikes(readAddress);
  const liked = isLiked(songId);
  const displayCount = Math.max(liked ? 1 : 0, likesCount);

  return (
    <Tooltip
      title={liked ? 'Liked' : 'Like'}
      description={liked ? 'Remove from Liked' : 'Save to Liked'}
    >
      <button
        type="button"
        className={`social-like-btn ${liked ? 'is-liked' : ''} ${className}`.trim()}
        onClick={(e) => toggleLike(songId, e)}
        aria-label={
          showCount && displayCount > 0
            ? `${liked ? 'Unlike track' : 'Like track'} (${displayCount})`
            : liked
              ? 'Unlike track'
              : 'Like track'
        }
        aria-pressed={liked}
      >
        <Heart size={13} fill={liked ? 'currentColor' : 'none'} />
        {showCount && displayCount > 0 && (
          <span className="social-like-count">{displayCount}</span>
        )}
      </button>
    </Tooltip>
  );
};
