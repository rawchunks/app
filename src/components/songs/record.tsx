import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FileJson,
  Loader2,
  ShieldCheck,
} from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useViewport } from '@/hooks/use-viewport';
import { sanitizeUiError } from '@/lib/api/errors';
import {
  fetchSongProvenance,
  type ProvenanceOrigin,
  type SongProvenanceRecord,
} from '@/lib/api/provenance';
import type { Song } from '@/lib/schema';

const ITEMS_PER_PAGE = 3;
const COMPACT_ITEMS_PER_PAGE = 2;

export interface Props {
  song: Song;
  disclosure?: SongProvenanceRecord | null;
  onOpenVerify?: () => void;
}

function originText(origin: ProvenanceOrigin): string {
  if (origin === 'human') return 'Human';
  if (origin === 'composite') return 'Human + AI';
  return 'AI';
}

function formatRatio(ratio: number | null | undefined): string {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return '—';
  return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
}

function shortHash(value: string | null | undefined): string {
  if (!value) return '—';
  return value.length > 18 ? `${value.slice(0, 8)}…${value.slice(-8)}` : value;
}

function downloadText(content: string, filename: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function isSlugChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
}

function safeSlug(title: string): string {
  const lower = title.trim().toLowerCase();
  let out = '';
  let prevDash = false;
  for (const ch of lower) {
    if (isSlugChar(ch)) {
      out += ch;
      prevDash = false;
    } else if (!prevDash && out.length > 0) {
      out += '-';
      prevDash = true;
    }
  }
  while (out.endsWith('-')) out = out.slice(0, -1);
  return out || 'track';
}

export const Provenance: React.FC<Props> = ({ song, disclosure: initialDisclosure, onOpenVerify }) => {
  const { height: viewportHeight } = useViewport();
  const [record, setRecord] = useState<SongProvenanceRecord | null>(initialDisclosure ?? null);
  const [loading, setLoading] = useState(Boolean(!initialDisclosure && song.id));
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<'json' | 'xml' | null>(null);
  const [page, setPage] = useState(0);

  useEffect(() => {
    if (initialDisclosure) {
      setRecord(initialDisclosure);
      setLoading(false);
      setError(null);
      return;
    }
    if (!song.id) {
      setRecord(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setPage(0);
    void fetchSongProvenance(song.id, 'json', controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setRecord(res);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setRecord(null);
          setError(sanitizeUiError(err, 'Session record unavailable'));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [song.id, initialDisclosure]);

  const observedRows = useMemo(() => {
    if (!record) return [];
    const layers = record.ingredients.map((item) => ({
      id: item.id,
      title: item.title,
      detail: item.role,
      origin: item.origin,
    }));
    const cuts = (record.regionsOfInterest ?? []).map((reg, idx) => {
      const start = reg.startSec ?? reg.start ?? 0;
      const end = reg.endSec ?? reg.end ?? start;
      return {
        id: `cut-${idx}`,
        title: reg.description?.trim() || reg.label?.trim() || `Section ${idx + 1}`,
        detail: `${start.toFixed(1)}s–${end.toFixed(1)}s`,
        origin: (reg.origin ?? record.classification) as ProvenanceOrigin,
      };
    });
    return [...layers, ...cuts];
  }, [record]);

  const itemsPerPage =
    viewportHeight > 0 && viewportHeight <= 700 ? COMPACT_ITEMS_PER_PAGE : ITEMS_PER_PAGE;
  const totalPages = Math.max(1, Math.ceil(observedRows.length / itemsPerPage));
  const clampedPage = Math.min(page, totalPages - 1);
  const visibleRows = observedRows.slice(
    clampedPage * itemsPerPage,
    (clampedPage + 1) * itemsPerPage,
  );

  const handleDownloadJson = async () => {
    if (!song.id) return;
    setDownloading('json');
    try {
      const data = await fetchSongProvenance(song.id, 'jsonld');
      if (!data) {
        toast.info('Publish this release to generate a signed audit record');
        return;
      }
      downloadText(
        JSON.stringify(data, null, 2),
        `${safeSlug(song.title)}-audit.json`,
        'application/ld+json; charset=utf-8',
      );
      toast.success('Downloaded Audit JSON');
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Audit JSON unavailable'));
    } finally {
      setDownloading(null);
    }
  };

  const handleDownloadXml = async () => {
    if (!song.id) return;
    setDownloading('xml');
    try {
      const xml = await fetchSongProvenance(song.id, 'xml');
      if (!xml) {
        toast.info('Publish this release to generate a Disclosure XML');
        return;
      }
      downloadText(xml, `${safeSlug(song.title)}-disclosure.xml`, 'application/xml; charset=utf-8');
      toast.success('Downloaded Disclosure XML');
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Disclosure XML unavailable'));
    } finally {
      setDownloading(null);
    }
  };

  const verified = Boolean(record?.verified);

  return (
    <aside className="record-panel" aria-label="Session Provenance Record">
      <div className="record-head">
        <span className="record-title">
          {verified ? <ShieldCheck size={13} /> : <AlertCircle size={13} />}
          <span>SESSION RECORD</span>
        </span>
        <Badge variant={verified ? 'primary' : 'muted'}>
          {loading ? 'LOADING' : verified ? 'SIGNED' : 'UNVERIFIED'}
        </Badge>
      </div>

      {loading ? (
        <div className="record-state">
          <Loader2 size={14} className="song-spin" />
          <span>Reading observed studio record…</span>
        </div>
      ) : error ? (
        <div className="record-state is-error" role="alert">
          <AlertCircle size={14} />
          <span>{error}</span>
        </div>
      ) : !record ? (
        <div className="record-state">
          <span>
            No signed record yet. Publish this release to create a verified session record.
          </span>
        </div>
      ) : (
        <>
          <div className="record-summary">
            <div className="record-stat">
              <span className="record-stat-lbl">OBSERVED</span>
              <span className="record-stat-val">{originText(record.classification)}</span>
            </div>
            <div className="record-stat">
              <span className="record-stat-lbl">HUMAN</span>
              <span className="record-stat-val">
                {formatRatio(record.aiDisclosure.humanCoverageRatio)}
              </span>
            </div>
            <div className="record-stat">
              <span className="record-stat-lbl">AI</span>
              <span className="record-stat-val">
                {formatRatio(record.aiDisclosure.aiCoverageRatio)}
              </span>
            </div>
          </div>

          <div className="record-layers">
            <div className="record-layers-head">
              <span>OBSERVED LAYERS &amp; CUTS ({observedRows.length})</span>
              {totalPages > 1 && (
                <div className="verify-pager">
                  <button
                    type="button"
                    className="verify-pager-btn"
                    disabled={clampedPage <= 0}
                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                    aria-label="Previous observed layers"
                  >
                    <ChevronLeft size={11} />
                  </button>
                  <span>
                    {clampedPage + 1}/{totalPages}
                  </span>
                  <button
                    type="button"
                    className="verify-pager-btn"
                    disabled={clampedPage >= totalPages - 1}
                    onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                    aria-label="Next observed layers"
                  >
                    <ChevronRight size={11} />
                  </button>
                </div>
              )}
            </div>

            {visibleRows.length === 0 ? (
              <div className="record-empty-rows">No observed layer cuts recorded.</div>
            ) : (
              <div className="record-rows">
                {visibleRows.map((row) => (
                  <div key={row.id} className="record-row">
                    <span className="record-row-name">{row.title}</span>
                    <span className="record-row-meta">{row.detail}</span>
                    <Badge
                      variant={
                        row.origin === 'human'
                          ? 'primary'
                          : row.origin === 'composite'
                            ? 'accent'
                            : 'secondary'
                      }
                    >
                      {originText(row.origin)}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </div>

          <details className="tech-inspect-block">
            <summary className="tech-inspect-summary">TECHNICAL INSPECTION</summary>
            <dl className="tech-inspect-grid">
              <div>
                <dt>SESSION DIGEST</dt>
                <dd title={record.snapshot?.merkleRoot}>{shortHash(record.snapshot?.merkleRoot)}</dd>
              </div>
              <div>
                <dt>SNAPSHOT ID</dt>
                <dd title={record.snapshot?.id}>{shortHash(record.snapshot?.id)}</dd>
              </div>
              <div>
                <dt>FORMAT</dt>
                <dd>{verified ? 'Signed Release Record' : 'Session Record'}</dd>
              </div>
              <div>
                <dt>PUBLISHER KEY</dt>
                <dd>{verified ? 'Verified Issuer Key' : 'Pending'}</dd>
              </div>
              <div>
                <dt>WATERMARK</dt>
                <dd>
                  {record.softBinding
                    ? `${record.softBinding.boundStemCount} bound`
                    : 'None'}
                </dd>
              </div>
              <div>
                <dt>BRANCH</dt>
                <dd>{record.branch?.name || 'main'}</dd>
              </div>
            </dl>
          </details>

          <div className="record-actions">
            <Button
              variant="ghost"
              size="xs"
              disabled={downloading !== null || !verified}
              onClick={() => void handleDownloadJson()}
            >
              {downloading === 'json' ? <Loader2 size={11} className="song-spin" /> : <FileJson size={11} />}
              <span>AUDIT JSON</span>
            </Button>
            <Button
              variant="ghost"
              size="xs"
              disabled={downloading !== null || !verified}
              onClick={() => void handleDownloadXml()}
            >
              {downloading === 'xml' ? <Loader2 size={11} className="song-spin" /> : <FileCode2 size={11} />}
              <span>DISCLOSURE XML</span>
            </Button>
            {onOpenVerify && (
              <Button variant="ghost" size="xs" onClick={onOpenVerify}>
                <ExternalLink size={11} />
                <span>VERIFY FILE</span>
              </Button>
            )}
          </div>
        </>
      )}

      <p className="record-legal">
        Observed session record only — not legal advice or proof of ownership.
      </p>
    </aside>
  );
};

export default Provenance;
