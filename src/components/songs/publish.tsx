import React, { useEffect, useId, useRef, useState } from 'react';
import { CircleAlert, Loader2, ShieldAlert, ShieldCheck } from 'lucide-react';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Tooltip } from '@/components/ui/tooltip';
import { NetworkGlyph, NetworkSelector } from '@/components/auth/network';
import { Report } from './check';
import { resolveNetworkName } from './creator';
import { checkBadgeVariant, checkStatusLabel, useCheck } from '@/hooks/use-check';
import { readPendingMint } from '@/hooks/use-mint';
import { address as formatAddress } from '@/lib/format';
import type { Mint, Pricing } from '@/lib/mint';
import type { Album, Song } from '@/lib/schema';

const DEFAULT_STREAM_PRICE = '0.01';
const DEFAULT_LICENSE_PRICE = '5';
const DEFAULT_LICENSES = '20';
const MAX_PRICING_VALUE = 1_000_000;

interface PricingErrors {
  stream?: string;
  license?: string;
  licenses?: string;
}

function formatInputNumber(value: number | null | undefined, fallback: string): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : fallback;
}

function initialPricingInputs(song: Song, pendingMint: Mint | null) {
  const source = pendingMint?.pricing ?? song;
  return {
    stream: formatInputNumber(source.stream_price, DEFAULT_STREAM_PRICE),
    license: formatInputNumber(source.license_price, DEFAULT_LICENSE_PRICE),
    licenses: formatInputNumber(source.licenses, DEFAULT_LICENSES),
  };
}

function validateStreamInput(raw: string): { value: number | null; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, error: 'Stream rate must be at least $0.01 / min' };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0.01) {
    return { value: null, error: 'Stream rate must be at least $0.01 / min' };
  }
  if (parsed > MAX_PRICING_VALUE) {
    return { value: null, error: 'Stream rate must be $1,000,000 or less' };
  }
  return { value: parsed };
}

function validateLicenseInput(raw: string): { value: number | null; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, error: 'License price must be at least $1' };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return { value: null, error: 'License price must be at least $1' };
  }
  if (parsed > MAX_PRICING_VALUE) {
    return { value: null, error: 'License price must be $1,000,000 or less' };
  }
  return { value: parsed };
}

function validateLicensesInput(raw: string): { value: number | null; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, error: 'Licenses must be a whole number (0 or more)' };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return { value: null, error: 'Licenses must be a whole number (0 or more)' };
  }
  if (parsed > MAX_PRICING_VALUE) {
    return { value: null, error: 'Licenses must be 1,000,000 or less' };
  }
  return { value: parsed };
}

export interface PublishModalProps {
  isOpen: boolean;
  onClose: () => void;
  song: Song | null;
  activeAddress?: string | null;
  formattedAddress?: string;
  albums?: Album[];
  onConfirm: (song: Song, pricing: Pricing) => Promise<boolean>;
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
  const streamId = useId();
  const licenseId = useId();
  const licensesId = useId();
  const errorId = useId();
  const streamRef = useRef<HTMLInputElement>(null);
  const licenseRef = useRef<HTMLInputElement>(null);
  const licensesRef = useRef<HTMLInputElement>(null);

  const { check, isChecking, isEnabled, defaultCredits, run } = useCheck(
    song?.id,
    isOpen && Boolean(song),
    song?.creator,
  );
  const [reportOpen, setReportOpen] = useState(false);
  const [confirmUnchecked, setConfirmUnchecked] = useState(false);
  const [pendingMint, setPendingMint] = useState<Mint | null>(() =>
    song && isOpen ? readPendingMint(song.id) : null,
  );
  const [streamInput, setStreamInput] = useState(() =>
    song ? initialPricingInputs(song, pendingMint).stream : DEFAULT_STREAM_PRICE,
  );
  const [licenseInput, setLicenseInput] = useState(() =>
    song ? initialPricingInputs(song, pendingMint).license : DEFAULT_LICENSE_PRICE,
  );
  const [licensesInput, setLicensesInput] = useState(() =>
    song ? initialPricingInputs(song, pendingMint).licenses : DEFAULT_LICENSES,
  );
  const [fieldErrors, setFieldErrors] = useState<PricingErrors>({});

  useEffect(() => {
    setReportOpen(false);
    setConfirmUnchecked(false);
    setFieldErrors({});
    if (!song || !isOpen) {
      setPendingMint(null);
      return;
    }
    const nextPending = readPendingMint(song.id);
    setPendingMint(nextPending);
    const initial = initialPricingInputs(song, nextPending);
    setStreamInput(initial.stream);
    setLicenseInput(initial.license);
    setLicensesInput(initial.licenses);
  }, [song?.id, isOpen]);

  useEffect(() => {
    if (!song || !isOpen) return;
    const nextPending = readPendingMint(song.id);
    setPendingMint(nextPending);
    if (nextPending?.pricing) {
      const locked = initialPricingInputs(song, nextPending);
      setStreamInput(locked.stream);
      setLicenseInput(locked.license);
      setLicensesInput(locked.licenses);
      setFieldErrors({});
    }
  }, [song?.id, isOpen, pending]);

  useEffect(() => {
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
  const isCrossMode = Boolean(song.metadata_cid && !song.chain_song_id);
  const isAlreadyMinted = Boolean(song.chain_song_id);
  const pricingLocked = pending || Boolean(pendingMint) || isCrossMode || isAlreadyMinted;
  const isUnchecked = Boolean(isEnabled && !isChecking && (!check || check.status === 'error'));
  const isMatchHeld = Boolean(
    isEnabled && check?.status === 'ready' && check.risk === 'match',
  );
  const confirmDisabled = pending || isChecking || isMatchHeld;
  const displayAddress = formattedAddress || formatAddress(activeAddress, '—');
  const firstError = fieldErrors.stream || (!isRemix ? fieldErrors.license || fieldErrors.licenses : undefined);

  const resolveAndValidatePricing = (): Pricing | null => {
    if (pricingLocked) {
      if (pendingMint?.pricing) {
        return pendingMint.pricing;
      }
      if (
        typeof song.stream_price === 'number' &&
        Number.isFinite(song.stream_price) &&
        (isRemix ||
          (typeof song.license_price === 'number' &&
            Number.isFinite(song.license_price) &&
            typeof song.licenses === 'number' &&
            Number.isSafeInteger(song.licenses)))
      ) {
        return {
          stream_price: song.stream_price,
          license_price: isRemix ? 0 : song.license_price!,
          licenses: isRemix ? 0 : song.licenses!,
        };
      }
    }

    const stream = validateStreamInput(streamInput);
    const license = isRemix ? { value: 0 } : validateLicenseInput(licenseInput);
    const licenses = isRemix ? { value: 0 } : validateLicensesInput(licensesInput);
    const nextErrors: PricingErrors = {
      ...(stream.error ? { stream: stream.error } : {}),
      ...(!isRemix && license.error ? { license: license.error } : {}),
      ...(!isRemix && licenses.error ? { licenses: licenses.error } : {}),
    };

    if (nextErrors.stream || nextErrors.license || nextErrors.licenses) {
      setFieldErrors(nextErrors);
      if (nextErrors.stream) streamRef.current?.focus();
      else if (nextErrors.license) licenseRef.current?.focus();
      else if (nextErrors.licenses) licensesRef.current?.focus();
      return null;
    }

    setFieldErrors({});
    return {
      stream_price: stream.value!,
      license_price: isRemix ? 0 : license.value!,
      licenses: isRemix ? 0 : licenses.value!,
    };
  };

  const executePublish = async (validated?: Pricing) => {
    const pricing = validated ?? resolveAndValidatePricing();
    if (!pricing) return;
    const ok = await onConfirm(song, pricing);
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
        dismissible={!pending}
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
              {pendingMint ? (
                <span className="publish-val publish-network-locked">
                  <NetworkGlyph
                    network={pendingMint.network}
                    name={resolveNetworkName(pendingMint.network) || pendingMint.network}
                  />
                  <span>{resolveNetworkName(pendingMint.network) || pendingMint.network}</span>
                </span>
              ) : (
                <div className={pending ? 'publish-network-wrap is-locked' : 'publish-network-wrap'}>
                  <NetworkSelector className="publish-network-selector" guide={false} />
                </div>
              )}
            </div>

            <div className="publish-spec-row">
              <span className="publish-label">TRACK TITLE</span>
              <span className="publish-val">{song.title}</span>
            </div>

            <div className="publish-spec-row">
              <span className="publish-label">ALBUM</span>
              <span className="publish-val">{albumLabel}</span>
            </div>

            {isRemix && (
              <div className="publish-spec-row">
                <span className="publish-label">EDITION</span>
                <span className="publish-val highlight-cyan">REMIX</span>
              </div>
            )}

            {isEnabled && (
              <div className="publish-spec-row publish-spec-row-wide">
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

          <div className={`publish-financials ${pricingLocked ? 'is-locked' : ''}`.trim()}>
            <div className="publish-financials-header">
              <span className="publish-financials-title">
                <CircleAlert size={13} aria-hidden="true" />
                <span>FINANCIALS</span>
              </span>
              <Badge variant={pricingLocked ? 'muted' : 'secondary'}>
                {pricingLocked ? 'LOCKED' : 'RATES'}
              </Badge>
            </div>

            <div className={`publish-financials-grid ${isRemix ? 'is-single' : ''}`.trim()}>
              <div className="publish-financials-field">
                <label htmlFor={streamId} className="publish-financials-label">
                  STREAM ($/M)
                </label>
                <input
                  ref={streamRef}
                  id={streamId}
                  type="number"
                  inputMode="decimal"
                  step="0.01"
                  min="0.01"
                  value={streamInput}
                  disabled={pricingLocked}
                  aria-invalid={Boolean(fieldErrors.stream) || undefined}
                  aria-describedby={fieldErrors.stream ? errorId : undefined}
                  onChange={(e) => {
                    const next = e.target.value;
                    setStreamInput(next);
                    if (fieldErrors.stream) {
                      const checkStream = validateStreamInput(next);
                      setFieldErrors((prev) => ({ ...prev, stream: checkStream.error }));
                    }
                  }}
                  onBlur={() => {
                    if (pricingLocked) return;
                    const checkStream = validateStreamInput(streamInput);
                    setFieldErrors((prev) => ({ ...prev, stream: checkStream.error }));
                  }}
                  className="cyber-input-field publish-financials-input"
                />
              </div>

              {!isRemix && (
                <>
                  <div className="publish-financials-field">
                    <label htmlFor={licenseId} className="publish-financials-label">
                      LICENSE ($)
                    </label>
                    <input
                      ref={licenseRef}
                      id={licenseId}
                      type="number"
                      inputMode="decimal"
                      step="1"
                      min="1"
                      value={licenseInput}
                      disabled={pricingLocked}
                      aria-invalid={Boolean(fieldErrors.license) || undefined}
                      aria-describedby={fieldErrors.license ? errorId : undefined}
                      onChange={(e) => {
                        const next = e.target.value;
                        setLicenseInput(next);
                        if (fieldErrors.license) {
                          const checkLicense = validateLicenseInput(next);
                          setFieldErrors((prev) => ({ ...prev, license: checkLicense.error }));
                        }
                      }}
                      onBlur={() => {
                        if (pricingLocked) return;
                        const checkLicense = validateLicenseInput(licenseInput);
                        setFieldErrors((prev) => ({ ...prev, license: checkLicense.error }));
                      }}
                      className="cyber-input-field publish-financials-input"
                    />
                  </div>

                  <div className="publish-financials-field">
                    <label htmlFor={licensesId} className="publish-financials-label">
                      LICENSES
                    </label>
                    <input
                      ref={licensesRef}
                      id={licensesId}
                      type="number"
                      inputMode="numeric"
                      step="1"
                      min="0"
                      value={licensesInput}
                      disabled={pricingLocked}
                      aria-invalid={Boolean(fieldErrors.licenses) || undefined}
                      aria-describedby={fieldErrors.licenses ? errorId : undefined}
                      onChange={(e) => {
                        const next = e.target.value;
                        setLicensesInput(next);
                        if (fieldErrors.licenses) {
                          const checkLicenses = validateLicensesInput(next);
                          setFieldErrors((prev) => ({ ...prev, licenses: checkLicenses.error }));
                        }
                      }}
                      onBlur={() => {
                        if (pricingLocked) return;
                        const checkLicenses = validateLicensesInput(licensesInput);
                        setFieldErrors((prev) => ({ ...prev, licenses: checkLicenses.error }));
                      }}
                      className="cyber-input-field publish-financials-input"
                    />
                  </div>
                </>
              )}
            </div>

            {firstError && (
              <div id={errorId} className="alert-error publish-financials-error" role="alert">
                <span>{firstError}</span>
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

          {isMatchHeld && (
            <div className="alert-error publish-match-hold" role="alert">
              <div className="publish-match-hold-head">
                <ShieldAlert size={14} aria-hidden="true" />
                <span>
                  Publication held — high audio similarity detected
                  {check?.score != null ? ` (${Math.round(check.score)}%)` : ''}.
                </span>
              </div>
              <p className="publish-match-hold-desc">
                Inspect the flagged timestamps, rework the overlapping section, and re-scan before
                publishing. Automated reference scans are not legal advice.
              </p>
              <div className="publish-match-hold-actions">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setReportOpen(true)}
                  disabled={pending}
                >
                  INSPECT REPORT
                </Button>
                {onEditSection && check?.matches?.[0] && (
                  <Button
                    type="button"
                    variant="primary"
                    size="xs"
                    onClick={() => {
                      const top = check.matches[0];
                      onClose();
                      onEditSection(song, { start: top.start, end: top.end });
                    }}
                    disabled={pending}
                  >
                    REWORK IN EDITOR
                  </Button>
                )}
              </div>
            </div>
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
                    const pricing = resolveAndValidatePricing();
                    if (!pricing) return;
                    if (isUnchecked) {
                      setConfirmUnchecked(true);
                      return;
                    }
                    await executePublish(pricing);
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
