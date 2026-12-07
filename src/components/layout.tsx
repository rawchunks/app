import React from 'react';
import { AudioWaveform, BarChart3, Radio, FileMusic } from 'lucide-react';
import { AccountChip } from '@/components/auth/chip';
import { useGuideOwner } from '@/components/guide/owners';
import { Player } from '@/components/playback/player';
import { Preview } from '@/components/preview';
import { Session } from '@/components/session/trigger';
import { Tooltip } from '@/components/ui/tooltip';
import { useHotkeys } from '@/hooks/use-hotkeys';
import type { Route } from '@/lib/routes';

export interface Props {
  current: Route;
  onNavigate: (route: Route) => void;
  children: React.ReactNode;
}

export const Layout: React.FC<Props> = ({ current, onNavigate, children }) => {
  const isWorkstation = current === 'editor' || current === 'video';
  useHotkeys(!isWorkstation);
  useGuideOwner({ id: 'navigation', scope: current, handles: step => step.id === 'A6', prepare: () => isWorkstation ? { target: 'editor.back', description: 'Use the workstation back button to leave the project.' } : { focus: '[aria-current="page"]' } });
  const navItems: { id: Route; label: string; Icon: React.ComponentType<{ className?: string }> }[] = [
    { id: 'studio', label: 'STUDIO', Icon: AudioWaveform },
    { id: 'profile', label: 'WORKSPACE', Icon: FileMusic },
    { id: 'dashboard', label: 'DASHBOARD', Icon: BarChart3 },
    { id: 'market', label: 'MARKET', Icon: Radio },
  ];

  return (
    <div className={`app-viewport viewport ${isWorkstation ? 'is-editor-route' : ''}`.trim()}>
      <div className="scanlines" />

      {/* Top Header Navigation (suppressed on full-page /editor and /video workstations) */}
      {!isWorkstation && (
        <header className="app-header">
          {/* Brand */}
          <Tooltip title="RAWCHUNKS" description="Open Studio" position="bottom">
            <button type="button" className="header-brand" onClick={() => onNavigate('studio')} aria-label="Rawchunks — open Studio">
              <img src="/branding/logo.svg" alt="Rawchunks" className="header-brand-logo" width={590} height={88} />
            </button>
          </Tooltip>

          {/* The 4 Core Visible Pages */}
          <nav className="service-switcher" aria-label="Services" data-guide="app.navigation">
            {navItems.map((item) => {
              const active = current === item.id || (current === 'song' && item.id === 'market');
              const Icon = item.Icon;
              return (
                <Tooltip key={item.id} title={item.label} position="bottom">
                  <button
                    type="button"
                    onClick={() => onNavigate(item.id)}
                    aria-label={item.label}
                    aria-current={active ? 'page' : undefined}
                    className={`service-nav-btn ${active ? 'active' : ''}`}
                  >
                    <span className="service-nav-icon"><Icon className="nav-icon-svg" /></span>
                    <span className="service-nav-label">{item.label}</span>
                  </button>
                </Tooltip>
              );
            })}
          </nav>

          {/* Account status, networks, funding, and guides */}
          <div className="header-actions">
            <Session />
            <AccountChip />
          </div>
        </header>
      )}

      {/* Main Service Viewport */}
      <main className="main-viewport">
        {children}
      </main>

      {/* Persistent Audio Transport Dock (unmounted on /song Stage Console and full-page workstations) */}
      {!isWorkstation && current !== 'song' && <Player />}
      {!isWorkstation && <Preview />}

      {/* Bottom Tab Navigation (visible on mobile, directly under the player strip) */}
      {!isWorkstation && (
        <nav className="tabbar" aria-label="Sections" data-guide="app.navigation">
          {navItems.map((item) => {
            const active = current === item.id || (current === 'song' && item.id === 'market');
            const Icon = item.Icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onNavigate(item.id)}
                aria-label={item.label}
                aria-current={active ? 'page' : undefined}
                className={`tabbar-btn ${active ? 'active' : ''}`}
              >
                <Icon className="tabbar-icon" />
                <span className="tabbar-label">{item.label}</span>
              </button>
            );
          })}
        </nav>
      )}
    </div>
  );
};
