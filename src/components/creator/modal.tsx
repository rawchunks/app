import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getProfiles, linkProfile, unlinkProfile } from 'thirdweb/wallets/in-app';
import type { Profile as ThirdwebLinkedProfile } from 'thirdweb/wallets';
import { AlertTriangle, Check, X } from 'lucide-react';
import { toast } from 'sonner';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { useProfile, type SocialLinkRecord, type SocialPlatform } from '@/hooks/use-profile';
import { uploadCover } from '@/lib/api/media';
import { thirdwebClient } from '@/lib/chain/client';
import {
  clearStoredOAuthProfile,
  getStoredOAuthProfile,
  rawchunksOAuthBridge,
} from '@/lib/oauth';
import {
  buildSocialUrl,
  findPlatform,
  isAlreadyLinkedCollisionError,
  LOGIN_PLATFORMS,
  PLATFORMS,
  sanitizeCreatorNickname,
  type ThirdwebStrategy,
} from './catalog';
import { CreatorCard } from './card';
import { SocialGlyph } from './glyphs';

type ModalListener = (open: boolean, address?: string | null) => void;
const listeners = new Set<ModalListener>();

export function openProfileModal(address?: string | null): void {
  for (const listener of listeners) {
    listener(true, address);
  }
}

export function closeProfileModal(): void {
  for (const listener of listeners) {
    listener(false);
  }
}

export function subscribeProfileModal(listener: ModalListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export interface ProfileModalProps {
  isOpen: boolean;
  onClose: () => void;
  address?: string | null;
}

export const ProfileModal: React.FC<ProfileModalProps> = ({
  isOpen,
  onClose,
  address,
}) => {
  const {
    nickname: currentNickname,
    avatar: currentAvatar,
    bio: currentBio,
    banner: currentBanner,
    socials: currentSocials,
    updateProfile,
  } = useProfile(address);

  const [nickname, setNickname] = useState('');
  const [avatar, setAvatar] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [bio, setBio] = useState('');
  const [socials, setSocials] = useState<SocialLinkRecord[]>([]);
  const [selectedPlatform, setSelectedPlatform] = useState<SocialPlatform>('x');
  const [socialInput, setSocialInput] = useState('');
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [uploadingBanner, setUploadingBanner] = useState(false);
  const [saving, setSaving] = useState(false);
  const [linkingStrategy, setLinkingStrategy] = useState<string | null>(null);
  const [linkedThirdwebProfiles, setLinkedThirdwebProfiles] = useState<ThirdwebLinkedProfile[]>([]);
  const [linkErrorBanner, setLinkErrorBanner] = useState<string | null>(null);

  const avatarInputRef = useRef<HTMLInputElement>(null);
  const bannerInputRef = useRef<HTMLInputElement>(null);
  const wasOpenRef = useRef(false);
  const hydratedAddressRef = useRef<string | null>(null);

  const refreshThirdwebProfiles = useCallback(async () => {
    try {
      const list = await getProfiles({ client: thirdwebClient });
      if (Array.isArray(list)) {
        setLinkedThirdwebProfiles(list);
      }
    } catch {
      // External wallet or no embedded session
    }
  }, []);

  useEffect(() => {
    rawchunksOAuthBridge();
  }, []);

  // Hydrate form ONLY on open transition or address switch (never clobber edits on background refetch)
  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      return;
    }
    const addrKey = (address || '').trim().toLowerCase();
    if (wasOpenRef.current && hydratedAddressRef.current === addrKey) {
      return;
    }
    wasOpenRef.current = true;
    hydratedAddressRef.current = addrKey;

    const initialSocials = Array.isArray(currentSocials) ? currentSocials : [];
    setNickname(sanitizeCreatorNickname(currentNickname, address) || '');
    setAvatar(currentAvatar || null);
    setBanner(currentBanner || null);
    setBio(currentBio || '');
    setSocials(initialSocials);
    const initialPlatform: SocialPlatform = initialSocials[0]?.platform ?? 'x';
    setSelectedPlatform(initialPlatform);
    const existingForInitial = initialSocials.find((s) => s.platform === initialPlatform);
    setSocialInput(existingForInitial?.url || existingForInitial?.handle || '');
    setLinkErrorBanner(null);
    void refreshThirdwebProfiles();
  }, [
    isOpen,
    address,
    currentNickname,
    currentAvatar,
    currentBanner,
    currentBio,
    currentSocials,
    refreshThirdwebProfiles,
  ]);

  const handleSelectPlatform = (platform: SocialPlatform) => {
    setSelectedPlatform(platform);
    const existing = socials.find((s) => s.platform === platform);
    setSocialInput(existing?.url || existing?.handle || '');
    setLinkErrorBanner(null);
  };

  const handleApplySocial = () => {
    const trimmed = socialInput.trim();
    if (!trimmed) {
      setSocials((prev) => prev.filter((s) => s.platform !== selectedPlatform));
      return;
    }
    const built = buildSocialUrl(selectedPlatform, trimmed);
    if (!built) {
      const meta = findPlatform(selectedPlatform);
      toast.error(`Enter a valid ${meta?.label || selectedPlatform} handle or URL`);
      return;
    }
    setSocials((prev) => {
      const existing = prev.find((s) => s.platform === selectedPlatform);
      const nextRecord: SocialLinkRecord = {
        platform: selectedPlatform,
        handle: built.handle,
        url: built.url,
        verified: existing?.verified ?? false,
        providerId: existing?.providerId,
      };
      return [...prev.filter((s) => s.platform !== selectedPlatform), nextRecord];
    });
    const meta = findPlatform(selectedPlatform);
    toast.success(`${meta?.shortLabel || selectedPlatform} link updated`);
  };

  const handleRemoveSocial = (platform: SocialPlatform) => {
    setSocials((prev) => prev.filter((s) => s.platform !== platform));
    if (selectedPlatform === platform) {
      setSocialInput('');
    }
  };

  const handleImageUpload = async (
    e: React.ChangeEvent<HTMLInputElement>,
    kind: 'avatar' | 'banner',
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (kind === 'avatar') setUploadingAvatar(true);
    else setUploadingBanner(true);

    try {
      const imageUrl = await uploadCover(file, { userAddress: address ?? undefined });
      if (kind === 'avatar') {
        setAvatar(imageUrl);
        toast.success('Avatar uploaded');
      } else {
        setBanner(imageUrl);
        toast.success('Banner uploaded');
      }
    } catch (err) {
      const fallback = `${kind === 'avatar' ? 'Avatar' : 'Banner'} upload failed`;
      toast.error(err instanceof Error ? err.message : fallback);
    } finally {
      if (kind === 'avatar') {
        setUploadingAvatar(false);
        if (avatarInputRef.current) avatarInputRef.current.value = '';
      } else {
        setUploadingBanner(false);
        if (bannerInputRef.current) bannerInputRef.current.value = '';
      }
    }
  };

  const handleThirdwebLink = async (
    strategy: ThirdwebStrategy,
    platform: SocialPlatform,
    label: string,
  ) => {
    setLinkErrorBanner(null);
    setLinkingStrategy(strategy);
    try {
      const updated = await linkProfile({
        client: thirdwebClient,
        strategy,
      });
      setLinkedThirdwebProfiles(updated);

      const storedOAuth = getStoredOAuthProfile(strategy);
      if (storedOAuth) {
        setSocials((prev) => {
          const existing = prev.find((s) => s.platform === platform);
          const record: SocialLinkRecord = {
            platform,
            handle: existing?.handle || storedOAuth.handle,
            url: existing?.url || storedOAuth.url,
            verified: true,
            providerId: storedOAuth.providerId,
          };
          return [...prev.filter((s) => s.platform !== platform), record];
        });
      } else {
        const matched = updated.find((p) => p.type.toLowerCase() === strategy.toLowerCase());
        const rawId =
          matched?.details?.email ||
          matched?.details?.id ||
          matched?.details?.address ||
          strategy;
        const built = buildSocialUrl(platform, String(rawId));
        if (built) {
          setSocials((prev) => {
            const existing = prev.find((s) => s.platform === platform);
            const record: SocialLinkRecord = {
              platform,
              handle: existing?.handle || built.handle,
              url: existing?.url || built.url,
              verified: true,
              providerId: `${strategy}:${String(rawId).toLowerCase()}`,
            };
            return [...prev.filter((s) => s.platform !== platform), record];
          });
        }
      }
      toast.success(`${label} login connected`);
    } catch (err) {
      if (isAlreadyLinkedCollisionError(err)) {
        const msg = 'Account already linked to a different Creator.';
        setLinkErrorBanner(msg);
        toast.error(msg);
      } else {
        const fallback = err instanceof Error ? err.message : `Could not connect ${label}`;
        setLinkErrorBanner(fallback);
        toast.error(fallback);
      }
    } finally {
      setLinkingStrategy(null);
    }
  };

  const handleThirdwebUnlink = async (
    profileToUnlink: ThirdwebLinkedProfile,
    platform: SocialPlatform,
  ) => {
    if (linkedThirdwebProfiles.length <= 1) {
      toast.error('Cannot unlink your only login method');
      return;
    }
    setLinkErrorBanner(null);
    setLinkingStrategy(platform);
    try {
      const updated = await unlinkProfile({
        client: thirdwebClient,
        profileToUnlink,
      });
      setLinkedThirdwebProfiles(updated);
      clearStoredOAuthProfile(platform);
      setSocials((prev) =>
        prev.map((s) => (s.platform === platform ? { ...s, verified: false } : s)),
      );
      toast.success(`Disconnected ${platform.toUpperCase()} login`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to disconnect login');
    } finally {
      setLinkingStrategy(null);
    }
  };

  const handleSave = async () => {
    if (!address) {
      toast.error('Connect wallet first');
      return;
    }
    let finalSocials = socials;
    const pendingTrimmed = socialInput.trim();
    const existingSelected = socials.find((s) => s.platform === selectedPlatform);
    const existingVal = existingSelected?.url || existingSelected?.handle || '';
    if (pendingTrimmed && pendingTrimmed !== existingVal) {
      const built = buildSocialUrl(selectedPlatform, pendingTrimmed);
      if (built) {
        finalSocials = [
          ...socials.filter((s) => s.platform !== selectedPlatform),
          {
            platform: selectedPlatform,
            handle: built.handle,
            url: built.url,
            verified: existingSelected?.verified ?? false,
            providerId: existingSelected?.providerId,
          },
        ];
        setSocials(finalSocials);
      }
    }

    setLinkErrorBanner(null);
    setSaving(true);
    try {
      await updateProfile({
        nickname: nickname.trim() || null,
        avatar: avatar || null,
        bio: bio.trim() || null,
        banner: banner || null,
        socials: finalSocials,
      });
      onClose();
    } catch (err) {
      if (isAlreadyLinkedCollisionError(err)) {
        setLinkErrorBanner('Account already linked to a different Creator.');
      } else if (err instanceof Error) {
        setLinkErrorBanner(err.message);
      }
    } finally {
      setSaving(false);
    }
  };

  const selectedMeta = findPlatform(selectedPlatform) ?? PLATFORMS[0];
  const existingForSelected = socials.find((s) => s.platform === selectedPlatform);
  const busy = saving || uploadingAvatar || uploadingBanner || linkingStrategy !== null;

  return (
    <Modal
      guideOwner="profile"
      guideAnchor="account.profile-form"
      guideDraft
      isOpen={isOpen}
      onClose={onClose}
      title="EDIT CREATOR PROFILE"
      size="md"
    >
      <div className="profile-modal-body">
        <input
          type="file"
          ref={bannerInputRef}
          accept="image/*"
          className="hidden-file-input"
          onChange={(e) => void handleImageUpload(e, 'banner')}
        />
        <input
          type="file"
          ref={avatarInputRef}
          accept="image/*"
          className="hidden-file-input"
          onChange={(e) => void handleImageUpload(e, 'avatar')}
        />

        <CreatorCard
          variant="preview"
          address={address}
          nickname={nickname}
          avatar={avatar}
          bio={bio}
          banner={banner}
          socials={socials}
          onUploadBanner={() => bannerInputRef.current?.click()}
          onRemoveBanner={() => setBanner(null)}
          onUploadAvatar={() => avatarInputRef.current?.click()}
          onRemoveAvatar={() => setAvatar(null)}
        />

        <div className="cyber-input-wrap">
          <label className="cyber-input-label">NICKNAME</label>
          <input
            type="text"
            aria-label="Nickname"
            className="cyber-input-field"
            value={nickname}
            onChange={(e) => setNickname(e.target.value)}
            placeholder="ENTER NICKNAME..."
            maxLength={32}
          />
        </div>

        <div className="cyber-input-wrap">
          <div className="profile-modal-label-row">
            <label className="cyber-input-label">BIO</label>
            <span className={`profile-modal-char-count ${bio.length >= 260 ? 'near-limit' : ''}`}>
              {bio.length} / 280
            </span>
          </div>
          <textarea
            className="cyber-input-field profile-modal-bio-input"
            value={bio}
            onChange={(e) => setBio(e.target.value.slice(0, 280))}
            placeholder="TELL LISTENERS ABOUT YOUR SOUND, GENRES & COLLABS..."
            maxLength={280}
            rows={2}
          />
        </div>

        <div className="cyber-input-wrap">
          <div className="profile-modal-label-row">
            <label className="cyber-input-label">SHOWCASED SOCIALS ({socials.length}/12)</label>
          </div>

          <div className="profile-socials-catalog-grid" role="tablist" aria-label="Social platforms">
            {PLATFORMS.map((meta) => {
              const saved = socials.find((s) => s.platform === meta.platform);
              const isSelected = selectedPlatform === meta.platform;
              return (
                <button
                  key={meta.platform}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`profile-social-chip-btn ${isSelected ? 'active' : ''} ${saved ? 'has-link' : ''}`.trim()}
                  onClick={() => handleSelectPlatform(meta.platform)}
                >
                  <SocialGlyph platform={meta.platform} size={13} />
                  <span className="profile-social-chip-label">{meta.shortLabel}</span>
                  {saved && <span className="profile-modal-logo-dot" aria-hidden="true" />}
                </button>
              );
            })}
          </div>

          <div className="profile-social-editor-row">
            <div className="profile-social-editor-input-wrap">
              <span className="profile-social-editor-prefix" aria-hidden="true">
                <SocialGlyph platform={selectedMeta.platform} size={13} />
              </span>
              <input
                type="text"
                className="cyber-input-field profile-social-editor-input"
                aria-label={`${selectedMeta.label} URL or handle`}
                placeholder={selectedMeta.placeholder}
                value={socialInput}
                onChange={(e) => setSocialInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleApplySocial();
                  }
                }}
              />
            </div>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={handleApplySocial}
              disabled={busy}
            >
              {existingForSelected ? 'UPDATE' : 'ADD'}
            </Button>
            {existingForSelected && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => handleRemoveSocial(selectedPlatform)}
                disabled={busy}
                aria-label={`Remove ${selectedMeta.label}`}
              >
                <X size={12} />
              </Button>
            )}
          </div>

          {socials.length > 0 && (
            <div className="profile-socials-saved-list">
              {socials.map((item) => {
                const meta = findPlatform(item.platform);
                return (
                  <span key={item.platform} className="profile-socials-saved-pill">
                    <button
                      type="button"
                      className="profile-socials-saved-edit"
                      onClick={() => handleSelectPlatform(item.platform)}
                    >
                      <SocialGlyph platform={item.platform} size={11} />
                      <span>{meta?.shortLabel || item.platform}:</span>
                      <span className="profile-socials-saved-handle">{item.handle}</span>
                    </button>
                    <button
                      type="button"
                      className="profile-socials-saved-remove"
                      onClick={() => handleRemoveSocial(item.platform)}
                      aria-label={`Remove ${meta?.label || item.platform}`}
                    >
                      <X size={10} />
                    </button>
                  </span>
                );
              })}
            </div>
          )}
        </div>

        <div className="cyber-input-wrap">
          <label className="cyber-input-label">CONNECT ACCOUNTS</label>

          {linkErrorBanner && (
            <div className="alert alert-error" role="alert">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{linkErrorBanner}</span>
            </div>
          )}

          <div className="profile-modal-logo-grid">
            {LOGIN_PLATFORMS.map((item) => {
              const strategy = item.thirdwebStrategy;
              const label = item.platform === 'google' ? 'Google' : item.shortLabel;
              const storedOAuth = getStoredOAuthProfile(strategy);
              const linkedAuth = linkedThirdwebProfiles.find(
                (p) =>
                  p.type.toLowerCase() === strategy.toLowerCase() ||
                  (storedOAuth?.authIdentifier && p.details?.id === storedOAuth.authIdentifier),
              );
              const isLinked = Boolean(linkedAuth);
              const isLinking = linkingStrategy === strategy;
              return (
                <Tooltip
                  key={strategy}
                  title={isLinked ? `Disconnect ${label} login` : `Connect ${label} login`}
                  position="top"
                >
                  <button
                    type="button"
                    className={`profile-modal-logo-btn profile-login-pill-btn ${isLinked ? 'linked' : ''} ${isLinking ? 'linking' : ''}`.trim()}
                    disabled={busy}
                    onClick={() => {
                      if (linkedAuth) {
                        void handleThirdwebUnlink(linkedAuth, item.platform);
                      } else {
                        void handleThirdwebLink(strategy, item.platform, label);
                      }
                    }}
                    aria-label={isLinked ? `Disconnect ${label} login` : `Connect ${label} login`}
                  >
                    <SocialGlyph platform={item.platform} size={13} />
                    <span>{label}</span>
                    {isLinked && <Check size={10} aria-hidden="true" />}
                  </button>
                </Tooltip>
              );
            })}
          </div>
        </div>

        <div className="profile-modal-actions">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            CANCEL
          </Button>
          <Button variant="primary" size="sm" onClick={() => void handleSave()} disabled={busy}>
            {saving ? 'SAVING…' : 'SAVE PROFILE'}
          </Button>
        </div>
      </div>
    </Modal>
  );
};
