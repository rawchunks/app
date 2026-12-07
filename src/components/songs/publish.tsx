import React, { useEffect, useState } from 'react';
import { Loader2, ShieldAlert, ShieldCheck } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Tooltip } from '@/components/ui/tooltip';
import { NetworkSelector } from '@/components/auth/network';
import { Report } from './check';
import { checkBadgeVariant, checkStatusLabel, useCheck } from '@/hooks/use-check';
import { address as formatAddress } from '@/lib/format';
import type { Album, Song } from '@/lib/schema';

export interface PublishModalProps {
  isOpen: boolean;
  onClose: () => void;
  song: Song | null;
  activeAddress?: string | null;
  formattedAddress?: string;
  albums?: Album[];
  onConfirm: (song: Song) => Promise<boolean>;
  onEditSection?: (song: Song, range: { start: number; end: number }) => void;
  pending?: boolean;
}

export const PublishModal: React.FC<PublishModalProps> = ({
  isOpen,
  onClose,
  song,
  activeAddress,
  formattedAddress,
  albums = [],
  onConfirm,
  onEditSection,
  pending = false,
}) => {
  const { check, isChecking, isEnabled, defaultCredits, run } = useCheck(
    song?.id,
    isOpen && Boolean(song),
    song?.creator,
  );
  const [reportOpen, setReportOpen] = useState(false);
  const [matchAcknowledged, setMatchAcknowledged] = useState(false);
  const [confirmUnchecked, setConfirmUnchecked] = useState(false);

  useEffect(() => {
    setReportOpen(false);
    setMatchAcknowledged(false);
    setConfirmUnchecked(false);
  }, [song?.id, isOpen]);

  useEffect(() => {
    setMatchAcknowledged(false);
    if (check?.status === 'ready' || isChecking) {
      setConfirmUnchecked(false);
    }
  }, [check?.id, check?.status, isChecking]);

  if (!song) return null;

  const songAlbums = albums.filter(
    (a) => (song.album_ids?.includes(a.id) ?? false) || (a.song_ids?.includes(song.id) ?? false),
  );
  const albumLabel =
    songAlbums.length > 0
      ? songAlbums.map((a) => a.title).join(', ')
      : song.album_title || 'None (Single)';

  const isRemix = Boolean(song.is_remix || song.source);
  const isUnchecked = Boolean(isEnabled && !isChecking && (!check || check.status === 'error'));
  const requiresMatchAck = Boolean(
    isEnabled && check?.status === 'ready' && check.risk === 'match',
  );
  const confirmDisabled = pending || isChecking || (requiresMatchAck && !matchAcknowledged);
  const displayAddress = formattedAddress || formatAddress(activeAddress, '—');

  const executePublish = async () => {
    const ok = await onConfirm(song);
    if (ok) onClose();
  };

  return (
    <>
      <Modal
        guideOwner="publish"
        guideAnchor="publish.review"
        guideEntity={song.id}
        isOpen={isOpen}
        onClose={onClose}
        title="CONFIRM PUBLICATION"
        size="sm"
        className="publish-modal"
      >
        <div className="publish-content">
          <div className="publish-desc">
            {isRemix
              ? 'Publish your remix to the public Market for streaming.'
              : 'Publish this track to the public Market for streaming and remix licensing.'}
          </div>

          <div className="publish-specs">
            <div className="publish-spec-row">
              <span className="publish-label">ACCOUNT</span>
              <Tooltip title={activeAddress || ''} className="publish-val-wrap">
                <span className="publish-val">{displayAddress}</span>
              </Tooltip>
            </div>

            <div className="publish-spec-row">
              <span className="publish-label">NETWORK</span>
              <NetworkSelector className="publish-network-selector" guide={false} />
            </div>

            <div className="publish-spec-row">
              <span className="publish-label">TRACK TITLE</span>
              <span className="publish-val">{song.title}</span>
            </div>

            <div className="publish-spec-row">
              <span className="publish-label">ALBUM</span>
              <span className="publish-val">{albumLabel}</span>
            </div>

            <div className="publish-spec-row">
              <span className="publish-label">STREAM RATE</span>
              <span className="publish-val highlight-green">
                ${song.stream_price.toFixed(2)} / MIN
              </span>
            </div>

            {isRemix ? (
              <div className="publish-spec-row">
                <span className="publish-label">EDITION</span>
                <span className="publish-val highlight-cyan">REMIX</span>
              </div>
            ) : (
              <>
                <div className="publish-spec-row">
                  <span className="publish-label">TOTAL LICENSES</span>
                  <span className="publish-val highlight-cyan">{song.licenses}</span>
                </div>

                <div className="publish-spec-row">
                  <span className="publish-label">LICENSE PRICE</span>
                  <span className="publish-val highlight-cyan">
                    ${song.license_price.toFixed(2)}
                  </span>
                </div>
              </>
            )}

            {isEnabled && (
              <div className="publish-spec-row">
                <span className="publish-label">SIMILARITY</span>
                {isChecking ? (
                  <Badge variant="accent" clickable onClick={() => setReportOpen(true)}>
                    <Loader2 size={10} className="song-spin" />
                    <span>CHECKING…</span>
                  </Badge>
                ) : check?.status === 'ready' ? (
                  <Badge
                    variant={checkBadgeVariant(check)}
                    clickable
                    onClick={() => setReportOpen(true)}
                  >
                    {check.risk === 'clear' ? <ShieldCheck size={10} /> : <ShieldAlert size={10} />}
                    <span>{checkStatusLabel(check)}</span>
                  </Badge>
                ) : (
                  <Tooltip
                    title="Check Similarity"
                    description={
                      defaultCredits != null
                        ? `Compare against commercial tracks (${defaultCredits} CR)`
                        : 'Compare against commercial tracks'
                    }
                  >
                    <Button
                      variant="ghost"
                      size="xs"
                      className="publish-check-btn"
                      disabled={pending}
                      onClick={() => {
                        setConfirmUnchecked(false);
                        void run({ songId: song.id });
                      }}
                    >
                      <ShieldCheck size={11} />
                      <span>
                        {check?.status === 'error'
                          ? defaultCredits != null
                            ? `RETRY · ${defaultCredits} CR`
                            : 'RETRY'
                          : defaultCredits != null
                            ? `CHECK · ${defaultCredits} CR`
                            : 'CHECK'}
                      </span>
                    </Button>
                  </Tooltip>
                )}
              </div>
            )}
          </div>

          {confirmUnchecked && isUnchecked && (
            <div className="alert-warning publish-unchecked-warn" role="alert">
              <ShieldAlert size={14} aria-hidden="true" />
              <span>
                You haven&apos;t checked similarity. Are you sure you want to publish your song?
              </span>
            </div>
          )}

          {requiresMatchAck && (
            <label className="alert-error publish-match-ack">
              <Checkbox
                checked={matchAcknowledged}
                onCheckedChange={(checked) => setMatchAcknowledged(Boolean(checked))}
                disabled={pending}
              />
              <span>
                High similarity match detected
                {check?.score != null ? ` (${Math.round(check.score)}%)` : ''}. I confirm I hold
                rights to publish.
              </span>
            </label>
          )}

          <div className="modal-footer-row publish-actions">
            {confirmUnchecked && isUnchecked ? (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void executePublish()}
                  disabled={pending}
                >
                  {pending ? 'PUBLISHING…' : 'PUBLISH ANYWAY'}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  className="btn-solid"
                  onClick={() => {
                    setConfirmUnchecked(false);
                    void run({ songId: song.id });
                  }}
                  disabled={pending}
                >
                  <ShieldCheck size={12} />
                  <span>{defaultCredits != null ? `CHECK · ${defaultCredits} CR` : 'CHECK'}</span>
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" size="sm" onClick={onClose} disabled={pending}>
                  CANCEL
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  className="btn-solid"
                  onClick={async () => {
                    if (isUnchecked) {
                      setConfirmUnchecked(true);
                      return;
                    }
                    await executePublish();
                  }}
                  disabled={confirmDisabled}
                >
                  {pending ? 'PUBLISHING…' : isRemix ? 'PUBLISH REMIX' : 'CONFIRM & PUBLISH'}
                </Button>
              </>
            )}
          </div>
        </div>
      </Modal>

      <Report
        isOpen={reportOpen}
        onClose={() => setReportOpen(false)}
        song={song}
        onEditSection={
          onEditSection
            ? (target, range) => {
                setReportOpen(false);
                onClose();
                onEditSection(target, range);
              }
            : undefined
        }
      />
    </>
  );
};
