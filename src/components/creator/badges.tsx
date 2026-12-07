import React from 'react';
import { ExternalLink } from 'lucide-react';
import type { SocialLinkRecord } from '@/hooks/use-profile';
import { Tooltip } from '@/components/ui/tooltip';
import { findPlatform } from './catalog';
import { SocialGlyph } from './glyphs';

export interface CreatorSocialBadgesProps {
  socials?: SocialLinkRecord[] | null;
  compact?: boolean;
  className?: string;
}

export const CreatorSocialBadges: React.FC<CreatorSocialBadgesProps> = ({
  socials,
  compact = true,
  className = '',
}) => {
  if (!Array.isArray(socials) || socials.length === 0) return null;
  return (
    <div className={`creator-social-badges ${compact ? 'is-compact' : ''} ${className}`.trim()}>
      {socials.map((item) => {
        const meta = findPlatform(item.platform);
        const label = meta?.label || item.platform.toUpperCase();
        const displayHandle = item.handle || meta?.shortLabel || item.platform.toUpperCase();
        const isMail = item.url.startsWith('mailto:');
        const badgeNode = (
          <a
            href={item.url}
            target={isMail ? undefined : '_blank'}
            rel={isMail ? undefined : 'noopener noreferrer'}
            className={`creator-social-badge-pill ${compact ? 'compact' : ''} ${item.verified ? 'verified' : ''}`.trim()}
            aria-label={`${label}: ${displayHandle}`}
            onClick={(e) => e.stopPropagation()}
          >
            <SocialGlyph platform={item.platform} size={compact ? 11 : 12} />
            {!compact && <span className="creator-social-badge-handle">{displayHandle}</span>}
            {item.verified && <span className="creator-social-verified-dot" aria-hidden="true" />}
            {!compact && <ExternalLink size={10} className="creator-social-badge-ext" />}
          </a>
        );

        return (
          <Tooltip
            key={`${item.platform}:${item.handle}`}
            title={`${label}${item.verified ? ' ✓' : ''}`}
            description={displayHandle}
            position="top"
          >
            {badgeNode}
          </Tooltip>
        );
      })}
    </div>
  );
};
