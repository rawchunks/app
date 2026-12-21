import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Sliders } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Confirm } from '@/components/ui/confirm';
import { Modal } from '@/components/ui/modal';
import { Pages } from '@/components/ui/pages';
import { formatCr, VIDEO_COSTS } from '@/lib/video/pricing';
import type { Master, Quality, Resolution, Shot } from '@/lib/video/types';
import { Choice, type ChoiceOption } from '../controls';
import type { DetailSection, DetailState, PromptDraft } from '../meta';

const DETAIL_PAGE_CHAR_BUDGET = 520;

function splitTextChunks(text: string, maxChars: number): string[] {
  const clean = text.trim();
  if (!clean) return [''];
  if (clean.length <= maxChars) return [clean];

  const chunks: string[] = [];
  const paragraphs = clean.split('\n');
  let current = '';

  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };

  for (const para of paragraphs) {
    const candidate = current ? `${current}\n${para}` : para;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) flush();
    if (para.length <= maxChars) {
      current = para;
      continue;
    }
    // Split oversized single line on word boundaries
    const words = para.split(' ');
    for (const word of words) {
      const next = current ? `${current} ${word}` : word;
      if (next.length <= maxChars) {
        current = next;
      } else {
        if (current) flush();
        if (word.length > maxChars) {
          for (let i = 0; i < word.length; i += maxChars) {
            chunks.push(word.slice(i, i + maxChars));
          }
        } else {
          current = word;
        }
      }
    }
    flush();
  }
  flush();
  return chunks.length > 0 ? chunks : [clean];
}

function paginateDetailSections(sections: DetailSection[]): DetailSection[][] {
  const pages: DetailSection[][] = [];
  let page: DetailSection[] = [];
  let budget = 0;

  for (const sec of sections) {
    const chunks = splitTextChunks(sec.text, DETAIL_PAGE_CHAR_BUDGET);
    chunks.forEach((chunk, idx) => {
      const label = sec.label && chunks.length > 1 ? `${sec.label} (${idx + 1}/${chunks.length})` : sec.label;
      const weight = chunk.length + (label ? 36 : 0);
      if (page.length > 0 && budget + weight > DETAIL_PAGE_CHAR_BUDGET) {
        pages.push(page);
        page = [];
        budget = 0;
      }
      page.push({ label, text: chunk, mono: sec.mono });
      budget += weight;
    });
  }

  if (page.length > 0) pages.push(page);
  return pages.length > 0 ? pages : [[{ text: '' }]];
}

export interface DetailModalProps {
  detail: DetailState | null;
  thoughtStream: string;
  shots: Shot[];
  onClose: () => void;
  onEditShot: (shot: Shot) => void;
}

export const DetailModal: React.FC<DetailModalProps> = ({
  detail,
  thoughtStream,
  shots,
  onClose,
  onEditShot,
}) => {
  const [copied, setCopied] = useState(false);

  const liveSections = useMemo<DetailSection[]>(() => {
    if (!detail) return [];
    if (detail.liveThoughts) {
      return [{ text: thoughtStream || 'Waiting for Director notes…' }];
    }
    return detail.sections;
  }, [detail, thoughtStream]);

  const liveCopyText = useMemo(() => {
    if (!detail) return '';
    return detail.liveThoughts ? thoughtStream : detail.copyText;
  }, [detail, thoughtStream]);

  const pages = useMemo(() => paginateDetailSections(liveSections), [liveSections]);
  const [page, setPage] = useState(0);
  const prevTotalRef = useRef(pages.length);

  useEffect(() => {
    setCopied(false);
    setPage(detail?.liveThoughts ? Math.max(0, pages.length - 1) : 0);
    prevTotalRef.current = pages.length;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail]);

  // Keep live-streaming thoughts following the latest chunk when user is on the last page
  useEffect(() => {
    if (!detail?.liveThoughts) return;
    const prevLast = Math.max(0, prevTotalRef.current - 1);
    const nextLast = Math.max(0, pages.length - 1);
    setPage((cur) => (cur >= prevLast ? nextLast : Math.min(cur, nextLast)));
    prevTotalRef.current = pages.length;
  }, [detail?.liveThoughts, pages.length]);

  const clampedPage = Math.max(0, Math.min(page, pages.length - 1));

  const handleCopy = async () => {
    if (!liveCopyText) return;
    try {
      await navigator.clipboard.writeText(liveCopyText);
      setCopied(true);
      toast.success('Copied');
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error('Could not copy text');
    }
  };

  return (
    <Modal
      isOpen={Boolean(detail)}
      onClose={onClose}
      title={detail?.title ?? 'Details'}
      headerMeta={
        detail?.badge ? (
          <span className={`video-detail-badge is-${detail.badge.tone ?? 'muted'}`}>
            {detail.badge.label}
          </span>
        ) : undefined
      }
      size="md"
      className="video-detail-modal"
    >
      {detail && (
        <div className="video-detail-content">
          {detail.subtitle && <span className="video-detail-sub">{detail.subtitle}</span>}

          <Pages
            items={pages}
            perPage={1}
            intrinsic
            controlledPage={clampedPage}
            onPageChange={(next) => setPage(next)}
            label="details"
            pageClassName="video-detail-body"
            renderItem={(pageSections, pageIdx) => (
              <React.Fragment key={pageIdx}>
                {pageSections.map((sec, idx) => (
                  <div key={idx} className="video-detail-section">
                    {sec.label && <span className="video-detail-label">{sec.label}</span>}
                    <p className={`video-detail-text ${sec.mono ? 'is-mono' : ''}`}>{sec.text}</p>
                  </div>
                ))}
              </React.Fragment>
            )}
          />

          <div className="video-detail-actions">
            <div className="video-detail-action-btns">
              <button type="button" className="video-mini-btn" onClick={() => void handleCopy()}>
                {copied ? <Check size={12} /> : <Copy size={12} />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
              {detail.shotId && (
                <button
                  type="button"
                  className="video-primary-btn"
                  onClick={() => {
                    const target = shots.find((sh) => sh.id === detail.shotId);
                    onClose();
                    if (target) onEditShot(target);
                  }}
                >
                  <Sliders size={12} />
                  <span>Edit Shot</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
};

export interface SketchModalProps {
  isOpen: boolean;
  onClose: () => void;
  estimate: { unsketchedCount: number; halfCount: number; allCr: number; halfCr: number };
  choice: 'none' | 'half' | 'all';
  onChoiceChange: (mode: 'none' | 'half' | 'all') => void;
  isSketchingAll: boolean;
  onConfirm: (mode: 'none' | 'half' | 'all') => void;
}

export const SketchModal: React.FC<SketchModalProps> = ({
  isOpen,
  onClose,
  estimate,
  choice,
  onChoiceChange,
  isSketchingAll,
  onConfirm,
}) => {
  const { unsketchedCount: allCnt, halfCount: halfCnt, allCr, halfCr } = estimate;
  const options: ChoiceOption<'none' | 'half' | 'all'>[] = [
    {
      value: 'none',
      label: 'NO SKETCHES',
      badge: '0 CR',
      detail: 'Skip frame sketches and review or render directly',
    },
    {
      value: 'half',
      label: `HALF (${formatCr(halfCr)})`,
      badge: `${halfCnt} FRAMES`,
      detail: 'Sketch key section and scene opening frames first',
    },
    {
      value: 'all',
      label: `ALL (${formatCr(allCr)})`,
      badge: `${allCnt} FRAMES`,
      detail: 'Sketch every remaining unsketched shot opening frame',
    },
  ];

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Opening Sketches" size="sm" className="video-sketch-modal">
      <div className="video-upscale-body">
        <Choice value={choice} options={options} ariaLabel="Sketch coverage" onChange={onChoiceChange} />
        <div className="modal-footer-row video-upscale-actions">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Skip
          </Button>
          <Button variant="primary" size="sm" disabled={isSketchingAll} onClick={() => onConfirm(choice)}>
            {choice === 'none'
              ? 'Continue'
              : choice === 'half'
                ? `Sketch Half · ${formatCr(halfCr)}`
                : `Sketch All · ${formatCr(allCr)}`}
          </Button>
        </div>
      </div>
    </Modal>
  );
};

export interface UpscaleModalProps {
  mode: 'assemble' | 'save' | null;
  masterResolution?: Resolution | null;
  quality: Quality;
  choice: Master;
  assembleNote: string;
  onChoiceChange: (val: Master) => void;
  onAssembleNoteChange: (val: string) => void;
  onClose: () => void;
  onConfirm: () => void;
}

export const UpscaleModal: React.FC<UpscaleModalProps> = ({
  mode,
  masterResolution,
  quality,
  choice,
  assembleNote,
  onChoiceChange,
  onAssembleNoteChange,
  onClose,
  onConfirm,
}) => {
  const rawRes = masterResolution ?? quality ?? '720p';
  const currentRes = rawRes === '4k' ? '4K' : rawRes;
  const show1080 = rawRes !== '1080p' && rawRes !== '4k';
  const isSave = mode === 'save';

  const options: ChoiceOption<Master>[] = [
    {
      value: 'none',
      label: `Keep ${currentRes}`,
      badge: isSave ? 'FREE' : formatCr(VIDEO_COSTS.assemble),
      detail: isSave ? 'Save current master immediately' : 'Assemble cuts at current resolution',
    },
    ...(show1080
      ? [
          {
            value: '1080p' as const,
            label: 'Upscale to 1080p',
            badge: isSave ? formatCr(VIDEO_COSTS.upscale) : formatCr(VIDEO_COSTS.assembleUpscale),
            detail: 'Upscale master to 1080p without changing shots',
          },
        ]
      : []),
    {
      value: '4k',
      label: 'Upscale to 4K',
      badge: isSave ? formatCr(VIDEO_COSTS.upscale) : formatCr(VIDEO_COSTS.assembleUpscale),
      detail: 'Upscale master to 4K without changing shots',
    },
  ];

  const confirmCr = isSave
    ? choice === 'none'
      ? 0
      : VIDEO_COSTS.upscale
    : choice === 'none'
      ? VIDEO_COSTS.assemble
      : VIDEO_COSTS.assembleUpscale;

  return (
    <Modal isOpen={Boolean(mode)} onClose={onClose} title={isSave ? 'Save Master' : 'Assemble Master'} size="sm">
      <div className="video-upscale-body">
        <Choice value={choice} options={options} ariaLabel="Output resolution" onChange={onChoiceChange} />
        {mode === 'assemble' && (
          <label className="video-field">
            <span>Assembly Note (optional)</span>
            <input
              name="assembleNote"
              className="video-input"
              value={assembleNote}
              onChange={(e) => onAssembleNoteChange(e.target.value)}
              placeholder="Pacing, cut transitions, or color grade direction…"
            />
          </label>
        )}
        <div className="modal-footer-row video-upscale-actions">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" onClick={onConfirm}>
            {isSave
              ? choice === 'none'
                ? 'Save'
                : `Upscale & Save · ${formatCr(confirmCr)}`
              : choice === 'none'
                ? `Assemble · ${formatCr(confirmCr)}`
                : `Upscale & Assemble · ${formatCr(confirmCr)}`}
          </Button>
        </div>
      </div>
    </Modal>
  );
};

export interface PromptModalProps {
  draft: PromptDraft | null;
  onChange: (value: string) => void;
  onClose: () => void;
  onSave: () => void;
}

export const PromptModal: React.FC<PromptModalProps> = ({ draft, onChange, onClose, onSave }) => (
  <Modal isOpen={Boolean(draft)} onClose={onClose} title={draft?.title ?? 'Edit Prompt'} size="md">
    {draft && (
      <div className="video-prompt-modal-body">
        <textarea
          rows={10}
          className="video-textarea video-modal-textarea"
          value={draft.value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={
            draft.kind === 'scene'
              ? 'Describe the scene action, camera movement, lighting, and atmosphere…'
              : draft.kind === 'startFrame'
                ? 'Describe the opening keyframe composition, subject, lighting, and palette…'
                : draft.kind === 'endFrame'
                  ? 'Describe the closing keyframe composition, subject, and lighting…'
                  : 'Describe how to transform or retake this rendered clip…'
          }
        />
        <div className="modal-footer-row">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" onClick={onSave}>
            {draft.kind === 'clipEdit' ? 'Done' : 'Save Prompt'}
          </Button>
        </div>
      </div>
    )}
  </Modal>
);

export interface DiscardDialogProps {
  isOpen: boolean;
  songTitle: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

export const DiscardDialog: React.FC<DiscardDialogProps> = ({
  isOpen,
  songTitle,
  busy,
  onClose,
  onConfirm,
}) => (
  <Confirm
    isOpen={isOpen}
    onClose={onClose}
    onConfirm={onConfirm}
    title="DISCARD VIDEO DRAFT"
    description={
      <>
        Clear the current storyboard, sketches, and unsaved video cuts for <strong>{songTitle}</strong>? This cannot
        be undone.
      </>
    }
    confirmLabel="DISCARD DRAFT"
    cancelLabel="CANCEL"
    variant="danger"
    busy={busy}
  />
);
