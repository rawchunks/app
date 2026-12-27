import React, { useCallback, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  FileAudio,
  FileCheck2,
  Loader2,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useViewport } from '@/hooks/use-viewport';
import { sanitizeUiError } from '@/lib/api/errors';
import {
  PROVENANCE_SIDECAR_ACCEPT,
  isProvenanceSidecarFile,
  verifyProvenanceFile,
  type VerifyReport,
} from '@/lib/api/provenance';

const CODES_PER_PAGE = 3;
const COMPACT_CODES_PER_PAGE = 2;

export interface Props {
  onBack?: () => void;
}

function formatOriginDisplay(origin: string | null): string {
  if (!origin) return 'Not declared';
  const lower = origin.trim().toLowerCase();
  if (lower === 'human') return 'Human recorded';
  if (lower === 'composite') return 'Human + AI composite';
  if (lower === 'ai') return 'AI generated';
  return origin;
}

function formatDigestPreview(hex: string | null): string {
  if (!hex) return '—';
  return hex.length > 20 ? `${hex.slice(0, 10)}…${hex.slice(-8)}` : hex;
}

export const Verify: React.FC<Props> = ({ onBack }) => {
  const { height: viewportHeight } = useViewport();
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [sidecarFile, setSidecarFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<VerifyReport | null>(null);
  const [codePage, setCodePage] = useState(0);

  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const sidecarInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const runVerification = useCallback(async (file: File, sidecar?: File | null) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    setError(null);
    setCodePage(0);
    try {
      const result = await verifyProvenanceFile(file, sidecar, controller.signal);
      if (!controller.signal.aborted) {
        setReport(result);
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setReport(null);
        setError(sanitizeUiError(err, 'Could not inspect audio file'));
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setBusy(false);
    }
  }, []);

  const handleFilesSelected = useCallback(
    (incoming: FileList | File[]) => {
      const list = Array.from(incoming);
      if (list.length === 0) return;
      let nextAudio = audioFile;
      let nextSidecar = sidecarFile;
      for (const file of list) {
        if (isProvenanceSidecarFile(file.name)) {
          nextSidecar = file;
        } else {
          nextAudio = file;
        }
      }
      setAudioFile(nextAudio);
      setSidecarFile(nextSidecar);
      if (nextAudio) {
        void runVerification(nextAudio, nextSidecar);
      }
    },
    [audioFile, sidecarFile, runVerification],
  );

  const handleReset = () => {
    abortRef.current?.abort();
    setAudioFile(null);
    setSidecarFile(null);
    setReport(null);
    setError(null);
    setCodePage(0);
  };

  const codesPerPage =
    viewportHeight > 0 && viewportHeight <= 700 ? COMPACT_CODES_PER_PAGE : CODES_PER_PAGE;
  const totalCodePages = Math.max(
    1,
    Math.ceil((report?.validationCodes.length ?? 0) / codesPerPage),
  );
  const clampedCodePage = Math.min(codePage, totalCodePages - 1);
  const visibleCodes = (report?.validationCodes ?? []).slice(
    clampedCodePage * codesPerPage,
    (clampedCodePage + 1) * codesPerPage,
  );

  const statusTone = !report
    ? 'idle'
    : report.verified
      ? 'verified'
      : report.hasManifest
        ? 'warn'
        : 'none';

  return (
    <section className="verify-page" aria-label="Audio file verifier">
      <div className="verify-shell">
        <header className="verify-header">
          <div className="verify-header-left">
            {onBack && (
              <Button variant="ghost" size="xs" onClick={onBack} aria-label="Back to Studio">
                <ArrowLeft size={13} />
                <span>STUDIO</span>
              </Button>
            )}
            <div className="verify-title-group">
              <h1 className="verify-title">VERIFY AUDIO</h1>
              <span className="verify-subtitle">
                Inspect audio signatures, credentials, and content digests
              </span>
            </div>
          </div>
          {(audioFile || report) && (
            <Button variant="ghost" size="xs" onClick={handleReset} disabled={busy}>
              <RotateCcw size={12} />
              <span>CLEAR</span>
            </Button>
          )}
        </header>

        <div className="verify-grid">
          <div
            className={`verify-dropzone ${dragging ? 'is-dragging' : ''} ${audioFile ? 'has-file' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              handleFilesSelected(e.dataTransfer.files);
            }}
          >
            <input
              ref={audioInputRef}
              type="file"
              accept="audio/*,.wav,.flac,.mp3,.m4a,.mp4,.webm,.ogg,.opus"
              className="verify-hidden-input"
              aria-label="Select audio file to verify"
              onChange={(e) => {
                if (e.target.files) handleFilesSelected(e.target.files);
                e.target.value = '';
              }}
            />
            <input
              ref={sidecarInputRef}
              type="file"
              accept={PROVENANCE_SIDECAR_ACCEPT}
              className="verify-hidden-input"
              aria-label="Attach optional detached manifest sidecar"
              onChange={(e) => {
                const picked = e.target.files?.[0] ?? null;
                e.target.value = '';
                setSidecarFile(picked);
                if (audioFile) {
                  void runVerification(audioFile, picked);
                }
              }}
            />

            <div className="verify-drop-icon" aria-hidden="true">
              {busy ? (
                <Loader2 size={24} className="song-spin" />
              ) : audioFile ? (
                <FileAudio size={24} />
              ) : (
                <Upload size={24} />
              )}
            </div>

            <div className="verify-drop-copy">
              <strong className="verify-drop-heading">
                {busy
                  ? 'Inspecting file…'
                  : audioFile
                    ? audioFile.name
                    : 'Drop WAV, FLAC, MP3, M4A, or Opus file'}
              </strong>
              <span className="verify-drop-meta">
                {audioFile
                  ? `${(audioFile.size / (1024 * 1024)).toFixed(2)} MB${sidecarFile ? ` · Sidecar: ${sidecarFile.name}` : ''}`
                  : 'Optional detached credential sidecar supported'}
              </span>
            </div>

            <div className="verify-drop-actions">
              <Button
                variant="primary"
                size="sm"
                onClick={() => audioInputRef.current?.click()}
                disabled={busy}
                aria-label={audioFile ? 'Replace audio file' : 'Choose audio file'}
              >
                <Upload size={13} />
                <span className="verify-btn-full">{audioFile ? 'REPLACE AUDIO' : 'CHOOSE AUDIO'}</span>
                <span className="verify-btn-short">{audioFile ? 'AUDIO' : 'CHOOSE'}</span>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => sidecarInputRef.current?.click()}
                disabled={busy}
                aria-label={sidecarFile ? 'Change credential sidecar' : 'Add credential sidecar'}
              >
                <FileCheck2 size={13} />
                <span className="verify-btn-full">{sidecarFile ? 'CHANGE SIDECAR' : 'ADD SIDECAR'}</span>
                <span className="verify-btn-short">SIDECAR</span>
              </Button>
            </div>
          </div>

          <div className="verify-result-card" aria-live="polite">
            {error && (
              <div className="alert alert-error" role="alert">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>{error}</span>
              </div>
            )}

            {!report && !error && (
              <div className="verify-empty-state">
                <ShieldCheck size={20} aria-hidden="true" />
                <span>
                  Drop an exported track to inspect its signature, content digest, and observed
                  watermark.
                </span>
              </div>
            )}

            {report && (
              <div className="verify-report">
                <div className={`verify-status-row is-${statusTone}`}>
                  {statusTone === 'verified' ? (
                    <ShieldCheck size={16} aria-hidden="true" />
                  ) : (
                    <ShieldAlert size={16} aria-hidden="true" />
                  )}
                  <span className="verify-status-label">
                    {report.verified
                      ? 'SIGNATURE VERIFIED'
                      : report.hasManifest
                        ? 'MANIFEST PRESENT · UNVERIFIED'
                        : 'NO CREDENTIALS FOUND'}
                  </span>
                  <Badge
                    variant={
                      statusTone === 'verified'
                        ? 'primary'
                        : statusTone === 'warn'
                          ? 'warning'
                          : 'muted'
                    }
                  >
                    {report.mode.toUpperCase()}
                  </Badge>
                </div>

                <dl className="verify-facts">
                  <div className="verify-fact">
                    <dt>ORIGIN</dt>
                    <dd>{formatOriginDisplay(report.origin)}</dd>
                  </div>
                  <div className="verify-fact">
                    <dt>FORMAT</dt>
                    <dd>
                      {report.hasManifest
                        ? report.mode === 'sidecar'
                          ? 'Detached Record'
                          : 'Signed Release'
                        : 'Unsigned Audio'}
                    </dd>
                  </div>
                  <div className="verify-fact">
                    <dt>WATERMARK</dt>
                    <dd>
                      {report.watermarkDetected || report.watermarkCode !== null
                        ? 'Detected'
                        : 'Not detected'}
                    </dd>
                  </div>
                  <div className="verify-fact">
                    <dt>LAYERS</dt>
                    <dd>
                      {report.ingredientCount}
                      {report.regionsOfInterest.length > 0
                        ? ` · ${report.regionsOfInterest.length} spans`
                        : ''}
                    </dd>
                  </div>
                  <div className="verify-fact verify-fact-wide">
                    <dt>SESSION DIGEST</dt>
                    <dd className="verify-mono" title={report.merkleRoot ?? undefined}>
                      {formatDigestPreview(report.merkleRoot)}
                    </dd>
                  </div>
                  <div className="verify-fact verify-fact-wide">
                    <dt>SHA-256</dt>
                    <dd className="verify-mono" title={report.sha256 ?? undefined}>
                      {formatDigestPreview(report.sha256)}
                    </dd>
                  </div>
                </dl>

                {report.validationCodes.length > 0 && (
                  <div className="verify-codes">
                    <div className="verify-codes-head">
                      <span>VALIDATION CHECKS ({report.validationCodes.length})</span>
                      {totalCodePages > 1 && (
                        <div className="verify-pager">
                          <button
                            type="button"
                            className="verify-pager-btn"
                            disabled={clampedCodePage <= 0}
                            onClick={() => setCodePage((p) => Math.max(0, p - 1))}
                            aria-label="Previous validation checks"
                          >
                            <ChevronLeft size={12} />
                          </button>
                          <span>
                            {clampedCodePage + 1}/{totalCodePages}
                          </span>
                          <button
                            type="button"
                            className="verify-pager-btn"
                            disabled={clampedCodePage >= totalCodePages - 1}
                            onClick={() => setCodePage((p) => Math.min(totalCodePages - 1, p + 1))}
                            aria-label="Next validation checks"
                          >
                            <ChevronRight size={12} />
                          </button>
                        </div>
                      )}
                    </div>
                    <ul className="verify-code-list">
                      {visibleCodes.map((code, idx) => (
                        <li key={`${code}-${idx}`} className="verify-code-item">
                          {code}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        <footer className="verify-footer">
          Credential and digest inspection only — not legal advice or proof of ownership.
        </footer>
      </div>
    </section>
  );
};

export default Verify;
