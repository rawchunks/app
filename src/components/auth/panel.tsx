import React from 'react';
import {
  ArrowRight,
  BookOpen,
  Check,
  Copy,
  ExternalLink,
  LogOut,
  ShieldAlert,
  ShieldCheck,
  Wallet,
} from 'lucide-react';
import { CreatorCard } from '@/components/creator/card';
import { GUIDE_FLOWS } from '@/components/guide/steps';
import { useGuide } from '@/components/guide/tour';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import type { SocialLinkRecord } from '@/hooks/use-profile';
import { cn } from '@/lib/utils';

export interface AccountPanelProps {
  displayAddress: string | null;
  shortAddress: string;
  nickname?: string | null;
  avatar?: string | null;
  bio?: string | null;
  banner?: string | null;
  socials?: SocialLinkRecord[] | null;
  selectedExplorerUrl: string | null;
  copied: boolean;
  hasConsented: boolean;
  onCopy: () => void;
  onSend?: () => void;
  onEditProfile: () => void;
  onOpenTerms: () => void;
  onClose: () => void;
  onDisconnect: () => void;
}

export const AccountPanel: React.FC<AccountPanelProps> = ({
  displayAddress,
  shortAddress,
  nickname,
  avatar,
  bio,
  banner,
  socials,
  selectedExplorerUrl,
  copied,
  hasConsented,
  onCopy,
  onSend,
  onEditProfile,
  onOpenTerms,
  onClose,
  onDisconnect,
}) => {
  const { activePage, startFlow } = useGuide();

  return (
    <div
      className="session-modal-content"
      data-guide="account.panel"
      tabIndex={-1}
      aria-label="Account status"
    >
      <CreatorCard
        variant="account"
        dataGuide="account.profile-guides"
        address={displayAddress}
        nickname={nickname}
        avatar={avatar}
        bio={bio}
        banner={banner}
        socials={socials}
        onEdit={onEditProfile}
      />

      <div className="account-sheet-row">
        <span className="label account-row-label">
          <Wallet size={12} aria-hidden="true" />
          <span>WALLET</span>
        </span>
        <div className="account-wallet-controls">
          <span className="menu-address">{shortAddress}</span>
          <div className="menu-actions">
            {onSend ? (
              <Tooltip
                title="SEND"
                description="Send tokens from your wallet"
                position="top"
              >
                <button
                  type="button"
                  onClick={onSend}
                  aria-label="Send"
                  className="account-send-btn"
                >
                  <span className="account-send-label">SEND</span>
                  <ArrowRight className="icon account-send-arrow" aria-hidden="true" />
                </button>
              </Tooltip>
            ) : null}
            <Tooltip
              title={copied ? 'COPIED' : 'COPY ADDRESS'}
              description="Copy wallet address to clipboard"
              position="top"
            >
              <button
                type="button"
                onClick={onCopy}
                disabled={!displayAddress}
                aria-label="Copy address"
                className="menu-icon-btn"
              >
                {copied ? <Check className="icon" /> : <Copy className="icon" />}
              </button>
            </Tooltip>
            {selectedExplorerUrl ? (
              <Tooltip
                title="VIEW ON EXPLORER"
                description="Open wallet address in block explorer"
                position="top"
              >
                <a
                  href={selectedExplorerUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="View on explorer"
                  className="menu-icon-btn"
                >
                  <ExternalLink className="icon" />
                </a>
              </Tooltip>
            ) : null}
          </div>
        </div>
      </div>

      <div className="account-sheet-row">
        <span className="label account-row-label">
          <BookOpen size={12} aria-hidden="true" />
          <span>GUIDES</span>
        </span>
        <div className="account-sheet-guides">
          {[GUIDE_FLOWS[activePage], GUIDE_FLOWS.welcome].map((flow) => (
            <button
              key={flow.id}
              type="button"
              className="account-guide-pill"
              onClick={() => {
                onClose();
                startFlow(flow.id);
              }}
            >
              {flow.label}
            </button>
          ))}
        </div>
      </div>

      <div className="account-sheet-footer">
        <button
          type="button"
          className={cn('account-tos-footer-link', !hasConsented && 'unsigned')}
          onClick={onOpenTerms}
        >
          {hasConsented ? (
            <>
              <ShieldCheck size={11} className="session-grid-item-value-primary" />
              <span>
                <span className="account-tos-footer-link-action">TOS</span> signed
              </span>
            </>
          ) : (
            <>
              <ShieldAlert size={11} />
              <span className="account-tos-footer-link-action">Review &amp; sign TOS</span>
            </>
          )}
        </button>
        <Button variant="danger" size="sm" onClick={onDisconnect}>
          <LogOut size={13} />
          DISCONNECT
        </Button>
      </div>
    </div>
  );
};
