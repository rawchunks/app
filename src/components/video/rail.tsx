import React from 'react';
import { Film, Image as ImageIcon, Layers, Sliders, Sparkles } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';
import { MAX_ASSETS } from '@/lib/video/types';
import type { MobilePane, RailTab } from './meta';

export interface RailProps {
  baseId: string;
  railTab: RailTab;
  assetCount: number;
  onFocusPane: (pane: MobilePane) => void;
  children: React.ReactNode;
}

export const Rail: React.FC<RailProps> = ({
  baseId,
  railTab,
  assetCount,
  onFocusPane,
  children,
}) => (
  <aside className="video-rail" aria-label="Director & Shot Inspector">
    <div className="video-rail-tabs" role="tablist" aria-label="Studio Panels">
      <Tooltip title="Director" description="Plan scenes, monitor tasks & chat with Director">
        <button
          type="button"
          role="tab"
          id={`${baseId}-rail-director`}
          aria-selected={railTab === 'director'}
          className="video-rail-tab"
          onClick={() => onFocusPane('director')}
        >
          <Sparkles size={13} aria-hidden="true" />
          <span>Director</span>
        </button>
      </Tooltip>
      <Tooltip title="Edit Shot" description="Edit keyframes, prompt, timing, and rendered clip">
        <button
          type="button"
          role="tab"
          id={`${baseId}-rail-shot`}
          aria-selected={railTab === 'shot'}
          className="video-rail-tab"
          onClick={() => onFocusPane('shot')}
        >
          <Sliders size={13} aria-hidden="true" />
          <span>Edit Shot</span>
        </button>
      </Tooltip>
      <Tooltip title="References" description="Manage shared characters, locations & style refs">
        <button
          type="button"
          role="tab"
          id={`${baseId}-rail-refs`}
          aria-selected={railTab === 'refs'}
          className="video-rail-tab"
          onClick={() => onFocusPane('refs')}
        >
          <ImageIcon size={13} aria-hidden="true" />
          <span>
            Refs ({assetCount}/{MAX_ASSETS})
          </span>
        </button>
      </Tooltip>
    </div>

    {children}
  </aside>
);

const MOBILE_ITEMS = [
  { id: 'player', label: 'Player', icon: Film },
  { id: 'storyboard', label: 'Board', icon: Layers },
  { id: 'director', label: 'Director', icon: Sparkles },
  { id: 'shot', label: 'Shot', icon: Sliders },
  { id: 'refs', label: 'Refs', icon: ImageIcon },
] as const;

export interface MobileNavProps {
  mobilePane: MobilePane;
  onFocusPane: (pane: MobilePane) => void;
}

export const MobileNav: React.FC<MobileNavProps> = ({ mobilePane, onFocusPane }) => (
  <nav className="video-mobile-nav" aria-label="Studio Views">
    {MOBILE_ITEMS.map((item) => {
      const Icon = item.icon;
      const active = mobilePane === item.id;
      return (
        <button
          key={item.id}
          type="button"
          className={`video-mobile-btn ${active ? 'is-active' : ''}`}
          aria-current={active ? 'page' : undefined}
          onClick={() => onFocusPane(item.id)}
        >
          <Icon size={14} aria-hidden="true" />
          <span>{item.label}</span>
        </button>
      );
    })}
  </nav>
);
