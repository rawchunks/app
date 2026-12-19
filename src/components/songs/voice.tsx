import React, { useRef, useState } from 'react';
import { Loader2, Mic2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { findVoiceForSong, isVoiceEligible, openVoiceInStudio } from '@/hooks/use-studio';
import { useVoices, voiceReady } from '@/hooks/use-voices';
import { UnpaidError } from '@/lib/api/stream';
import { sanitizeError, saveSongVoice } from '@/lib/api/voices';
import { openGate } from '@/lib/gate';
import type { Song } from '@/lib/schema';

export interface VoiceActionProps {
  song: Song;
  variant?: 'inspector' | 'feed';
  disabled?: boolean;
}

export const VoiceAction: React.FC<VoiceActionProps> = ({
  song,
  variant = 'inspector',
  disabled = false,
}) => {
  const { userAddress, readAddress, addresses } = useSelectedUserAddress();
  const activeAddrRef = useRef(userAddress || readAddress);
  activeAddrRef.current = userAddress || readAddress;
  const { voices, remember: rememberVoice, refresh: refreshVoices } = useVoices(readAddress);
  const [saving, setSaving] = useState(false);

  const eligible = !disabled && isVoiceEligible(song, addresses);
  if (!eligible) return null;

  const savedVoice = findVoiceForSong(voices, song.id);
  const isReady = Boolean(
    savedVoice && (voiceReady(savedVoice, 'instant') || voiceReady(savedVoice, 'trained')),
  );
  const isIsolating = saving || Boolean(savedVoice && !isReady && savedVoice.status !== 'error');

  const handleClick = async (retry = false): Promise<void> => {
    if (isIsolating) return;
    if (isReady && savedVoice) {
      openVoiceInStudio(savedVoice.id);
      return;
    }
    if (!activeAddrRef.current) {
      const ok = await openGate({ steps: ['login', 'terms'] });
      if (!ok) return;
    }
    const addr = activeAddrRef.current;
    if (!addr) return;
    setSaving(true);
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
        setSaving(false);
        const funded = await openGate({
          steps: ['terms', 'funding'],
          reason: 'Out of credits. Add credits to continue.',
        });
        if (funded) await handleClick(true);
        return;
      }
      toast.error(sanitizeError(err, 'Could not save voice.'));
    } finally {
      setSaving(false);
    }
  };

  const stateClass = isIsolating ? 'is-isolating' : isReady ? 'is-ready' : '';
  const title = isIsolating
    ? 'Isolating voice'
    : isReady
      ? 'Voice in library'
      : 'Save voice to library';
  const description = isIsolating
    ? 'Preparing vocal profile'
    : isReady
      ? 'Use this voice in Studio'
      : 'Extract vocals to My Voices (0 CR)';
  const ariaLabel = isReady ? 'Voice in library' : 'Save voice to library';
  const icon = isIsolating ? <Loader2 size={12} className="song-spin" /> : <Mic2 size={12} />;

  if (variant === 'feed') {
    return (
      <Tooltip title={title} description={description}>
        <Button
          variant="ghost"
          size="xs"
          className={`variation-voice-btn ${stateClass}`.trim()}
          disabled={isIsolating}
          onClick={() => void handleClick()}
          aria-label={ariaLabel}
        >
          {icon}
        </Button>
      </Tooltip>
    );
  }

  return (
    <Tooltip title={title} description={description}>
      <button
        type="button"
        className={`finder-inspector-voice-btn ${stateClass}`.trim()}
        disabled={isIsolating}
        onClick={() => void handleClick()}
        aria-label={ariaLabel}
      >
        {icon}
      </button>
    </Tooltip>
  );
};
