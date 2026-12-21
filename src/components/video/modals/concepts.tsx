import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  Palette,
  Send,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Pages } from '@/components/ui/pages';
import { Tooltip } from '@/components/ui/tooltip';
import { formatCr, VIDEO_COSTS } from '@/lib/video/pricing';
import { MAX_ASSETS, type Score } from '@/lib/video/types';
import { assetRoleLabel, assetRoleShort, type Board, type Concept } from '../meta';

export interface ConceptsModalProps {
  isOpen: boolean;
  onClose: () => void;
  board: Board | null | undefined;
  score: Score | null;
  selectedConceptId: string | null;
  onSelectConcept: (id: string) => void;
  followUp: string;
  onFollowUpChange: (val: string) => void;
  editScope: 'single' | 'all';
  onEditScopeChange: (scope: 'single' | 'all') => void;
  styleCount: number;
  styleLabel: string;
  styleFullLabel: string;
  styleDescription: string;
  resolveStyleLabel: (styleId?: string) => string;
  onOpenStyles: () => void;
  onResetStyle: () => void;
  isConcepting: boolean;
  busyApproving: boolean;
  onIterate: (scope: 'single' | 'all') => void;
  onApprove: (conceptId?: string) => void;
}

interface MediaItem {
  key: string;
  url: string | null;
  badge: string;
  label: string;
  prompt: string;
  isUser?: boolean;
}

interface RefEntry {
  key: string;
  badge: string;
  label: string;
  prompt: string;
  mediaIdx?: number;
  isUser?: boolean;
  planned?: boolean;
}

export const ConceptsModal: React.FC<ConceptsModalProps> = ({
  isOpen,
  onClose,
  board,
  score,
  selectedConceptId,
  onSelectConcept,
  followUp,
  onFollowUpChange,
  editScope,
  onEditScopeChange,
  styleCount,
  styleLabel,
  styleFullLabel,
  styleDescription,
  resolveStyleLabel,
  onOpenStyles,
  onResetStyle,
  isConcepting,
  busyApproving,
  onIterate,
  onApprove,
}) => {
  const options = board?.options ?? [];
  const freeLeft = Math.max(0, (board?.maxFreeEdits ?? 3) - (board?.editsUsed ?? 0));
  const activeConceptId = selectedConceptId ?? options[0]?.id ?? null;
  const paidFollowUpCr = editScope === 'all' ? VIDEO_COSTS.conceptsAll : VIDEO_COSTS.conceptsSingle;
  const busyConceptAction = isConcepting || busyApproving;

  const [expandedConceptId, setExpandedConceptId] = useState<string | null>(null);
  const [expandedMediaIdx, setExpandedMediaIdx] = useState(0);
  const [expandedInfoTab, setExpandedInfoTab] = useState<'world' | 'arcs' | 'refs'>('world');
  const [mobileDetailPane, setMobileDetailPane] = useState<'media' | 'details'>('media');

  useEffect(() => {
    if (!isOpen) {
      setExpandedConceptId(null);
      setExpandedMediaIdx(0);
      setExpandedInfoTab('world');
      setMobileDetailPane('media');
    }
  }, [isOpen]);

  useEffect(() => {
    if (expandedConceptId && !options.some((c) => c.id === expandedConceptId)) {
      setExpandedConceptId(null);
    }
  }, [expandedConceptId, options]);

  const expandedConcept: Concept | null = useMemo(
    () => (expandedConceptId ? options.find((c) => c.id === expandedConceptId) ?? null : null),
    [expandedConceptId, options],
  );

  const expandedIndex = expandedConcept ? options.findIndex((c) => c.id === expandedConcept.id) : -1;

  const sectionLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const sec of score?.sections ?? []) {
      map.set(sec.id, sec.label);
    }
    return map;
  }, [score?.sections]);

  const mediaItems = useMemo<MediaItem[]>(() => {
    if (!expandedConcept) return [];
    const items: MediaItem[] = [
      {
        key: `${expandedConcept.id}-opener`,
        url: expandedConcept.openingFrame?.url ?? null,
        badge: 'SHOT 01',
        label: 'Opening Scene',
        prompt: expandedConcept.openingPrompt || '',
      },
    ];
    for (const ref of expandedConcept.assets ?? []) {
      const isUser = Boolean(ref.userProvided || ref.source === 'uploaded');
      items.push({
        key: ref.id,
        url: ref.url,
        badge: isUser ? 'Yours' : assetRoleShort(ref.role),
        label: `${assetRoleLabel(ref.role)} · ${ref.label}`,
        prompt: ref.prompt || '',
        isUser,
      });
    }
    return items;
  }, [expandedConcept]);

  const safeMediaIdx = mediaItems.length > 0 ? Math.max(0, Math.min(expandedMediaIdx, mediaItems.length - 1)) : 0;
  const activeMedia = mediaItems[safeMediaIdx] ?? null;

  const expandedArcs = useMemo(() => expandedConcept?.sectionArcs ?? [], [expandedConcept]);

  const expandedRefEntries = useMemo<RefEntry[]>(() => {
    if (!expandedConcept) return [];
    const entries: RefEntry[] = [];
    (expandedConcept.assets ?? []).forEach((ref, idx) => {
      const isUser = Boolean(ref.userProvided || ref.source === 'uploaded');
      entries.push({
        key: `asset-${ref.id}`,
        badge: isUser ? 'Yours' : assetRoleShort(ref.role),
        label: ref.label,
        prompt: ref.prompt || '',
        mediaIdx: idx + 1,
        isUser,
      });
    });
    (expandedConcept.plannedRefs ?? []).forEach((pr, idx) => {
      entries.push({
        key: `planned-${idx}`,
        badge: `+${assetRoleShort(pr.role)}`,
        label: pr.label,
        prompt: pr.prompt,
        planned: true,
      });
    });
    return entries;
  }, [expandedConcept]);

  const openExpanded = (conceptId: string, mediaIdx = 0) => {
    setExpandedConceptId(conceptId);
    setExpandedMediaIdx(mediaIdx);
    setExpandedInfoTab('world');
    setMobileDetailPane('media');
  };

  return (
    <Modal
      isOpen={isOpen && options.length > 0}
      onClose={onClose}
      title={expandedConcept ? `Concept 0${expandedIndex + 1} · ${expandedConcept.title}` : 'Choose Visual Concept'}
      headerMeta={
        <span className={`video-concept-quota ${freeLeft === 0 ? 'is-paid' : ''}`}>
          {freeLeft > 0
            ? `${freeLeft} free edit${freeLeft === 1 ? '' : 's'} left`
            : `Edits paid · ${formatCr(paidFollowUpCr)}`}
        </span>
      }
      size="xl"
      className="video-concepts-modal"
    >
      <div className="video-concepts-shell">
        {expandedConcept ? (
          /* IN-MODAL EXPANDED CONCEPT VIEW (Zero Popover-over-Modal conflicts, Zero Internal Scroll) */
          <div className="video-concept-expand-view" data-mobile-tab={mobileDetailPane}>
            <div className="video-concept-expand-bar">
              <button
                type="button"
                className="video-mini-btn"
                onClick={() => setExpandedConceptId(null)}
                aria-label="Back to all concepts"
              >
                <ArrowLeft size={12} aria-hidden="true" />
                <span>All {options.length}</span>
              </button>

              <div className="video-concept-expand-switch" role="tablist" aria-label="Switch concept">
                {options.map((opt, idx) => {
                  const isViewed = opt.id === expandedConcept.id;
                  return (
                    <Tooltip key={opt.id} title={opt.title} description={opt.tagline}>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={isViewed}
                        className={`video-seg-btn ${isViewed ? 'active' : ''}`}
                        onClick={() => {
                          setExpandedConceptId(opt.id);
                          setExpandedMediaIdx(0);
                        }}
                      >
                        0{idx + 1}
                      </button>
                    </Tooltip>
                  );
                })}
              </div>

              <div className="video-concept-expand-mobile-tabs" role="tablist" aria-label="Expanded concept view">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileDetailPane === 'media'}
                  className={`video-seg-btn ${mobileDetailPane === 'media' ? 'active' : ''}`}
                  onClick={() => setMobileDetailPane('media')}
                >
                  Media
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mobileDetailPane === 'details'}
                  className={`video-seg-btn ${mobileDetailPane === 'details' ? 'active' : ''}`}
                  onClick={() => setMobileDetailPane('details')}
                >
                  Details
                </button>
              </div>

              <button
                type="button"
                className={`video-mini-btn video-concept-select-btn ${activeConceptId === expandedConcept.id ? 'active' : ''}`}
                disabled={busyConceptAction}
                aria-pressed={activeConceptId === expandedConcept.id}
                onClick={() => onSelectConcept(expandedConcept.id)}
              >
                <Check size={11} aria-hidden="true" />
                <span>{activeConceptId === expandedConcept.id ? 'Selected' : 'Select'}</span>
              </button>
            </div>

            <div className="video-concept-expand-body">
              {/* Left Column: Full-Res Artwork Stage + Thumbnail Strip */}
              <div className="video-concept-expand-media">
                <div className="video-concept-expand-stage">
                  {activeMedia?.url ? (
                    <img
                      src={activeMedia.url}
                      alt={activeMedia.label}
                      className="video-concept-expand-img"
                    />
                  ) : (
                    <div className="video-concept-placeholder">
                      <ImageIcon size={24} aria-hidden="true" />
                    </div>
                  )}
                  {activeMedia && (
                    <span className={`video-concept-chip ${activeMedia.isUser ? 'is-user' : ''}`}>
                      {activeMedia.badge} · {activeMedia.label}
                    </span>
                  )}
                  {mediaItems.length > 1 && (
                    <div className="video-concept-stage-nav">
                      <button
                        type="button"
                        className="video-icon-btn"
                        aria-label="Previous artwork"
                        onClick={() =>
                          setExpandedMediaIdx((i) => (i - 1 + mediaItems.length) % mediaItems.length)
                        }
                      >
                        <ChevronLeft size={13} />
                      </button>
                      <button
                        type="button"
                        className="video-icon-btn"
                        aria-label="Next artwork"
                        onClick={() => setExpandedMediaIdx((i) => (i + 1) % mediaItems.length)}
                      >
                        <ChevronRight size={13} />
                      </button>
                    </div>
                  )}
                </div>

                {mediaItems.length > 1 && (
                  <div className="video-concept-expand-thumbs" role="tablist" aria-label="Concept visuals">
                    {mediaItems.map((item, idx) => (
                      <Tooltip key={item.key} title={item.label} description={item.prompt || undefined}>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={idx === safeMediaIdx}
                          className={`video-concept-thumb-btn ${idx === safeMediaIdx ? 'is-active' : ''}`}
                          onClick={() => setExpandedMediaIdx(idx)}
                        >
                          {item.url ? (
                            <img src={item.url} alt={item.label} className="video-concept-thumb-img" />
                          ) : (
                            <ImageIcon size={12} aria-hidden="true" />
                          )}
                          <span className="video-concept-thumb-tag">{item.badge}</span>
                        </button>
                      </Tooltip>
                    ))}
                  </div>
                )}

                {activeMedia?.prompt && (
                  <div className="video-concept-expand-caption">
                    <strong>{activeMedia.label}:</strong> {activeMedia.prompt}
                  </div>
                )}
              </div>

              {/* Right Column: Tagline + Zero-Scroll Tabbed Bible / Arcs / Refs */}
              <div className="video-concept-expand-info">
                <p className="video-concept-expand-tagline">{expandedConcept.tagline}</p>

                <div className="video-concept-info-tabs" role="tablist" aria-label="Concept details">
                  {(
                    [
                      { id: 'world', label: 'World' },
                      { id: 'arcs', label: `Arcs (${expandedArcs.length})` },
                      { id: 'refs', label: `Refs (${expandedRefEntries.length})` },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={expandedInfoTab === tab.id}
                      className={`video-seg-btn ${expandedInfoTab === tab.id ? 'active' : ''}`}
                      onClick={() => setExpandedInfoTab(tab.id)}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                {expandedInfoTab === 'world' && (
                  <div className="video-concept-info-panel" role="tabpanel">
                    <div className="video-concept-world-section">
                      <span className="video-detail-label">Concept</span>
                      <p className="video-concept-info-text">{expandedConcept.bible.concept}</p>
                    </div>
                    <div className="video-concept-bible-grid">
                      {expandedConcept.bible.look && (
                        <div className="video-concept-bible-item">
                          <span className="video-detail-label">Look</span>
                          <p className="video-concept-info-text">{expandedConcept.bible.look}</p>
                        </div>
                      )}
                      {expandedConcept.bible.palette && (
                        <div className="video-concept-bible-item">
                          <span className="video-detail-label">Palette</span>
                          <p className="video-concept-info-text">{expandedConcept.bible.palette}</p>
                        </div>
                      )}
                      {expandedConcept.bible.lens && (
                        <div className="video-concept-bible-item">
                          <span className="video-detail-label">Lens</span>
                          <p className="video-concept-info-text">{expandedConcept.bible.lens}</p>
                        </div>
                      )}
                      {expandedConcept.bible.lighting && (
                        <div className="video-concept-bible-item">
                          <span className="video-detail-label">Lighting</span>
                          <p className="video-concept-info-text">{expandedConcept.bible.lighting}</p>
                        </div>
                      )}
                      {expandedConcept.bible.motif && (
                        <div className="video-concept-bible-item">
                          <span className="video-detail-label">Motif</span>
                          <p className="video-concept-info-text">{expandedConcept.bible.motif}</p>
                        </div>
                      )}
                    </div>
                    {expandedConcept.openingPrompt && (
                      <div className="video-concept-world-section">
                        <span className="video-detail-label">Opening Shot Prompt</span>
                        <p className="video-concept-info-text">{expandedConcept.openingPrompt}</p>
                      </div>
                    )}
                  </div>
                )}

                {expandedInfoTab === 'arcs' && (
                  <div className="video-concept-info-panel" role="tabpanel">
                    <Pages
                      items={expandedArcs}
                      perPage={3}
                      resetKey={expandedConcept.id}
                      label="section arcs"
                      pageClassName="video-concept-list"
                      empty={<p className="video-dim">No section arcs defined for this concept.</p>}
                      renderItem={(arc, idx) => (
                        <div key={`${arc.sectionId}-${idx}`} className="video-concept-list-card">
                          <div className="video-concept-list-head">
                            <strong>{sectionLabelById.get(arc.sectionId) ?? arc.sectionId}</strong>
                            {arc.location && <span className="video-dim">{arc.location}</span>}
                          </div>
                          <p className="video-concept-info-text">{arc.arc}</p>
                        </div>
                      )}
                    />
                  </div>
                )}

                {expandedInfoTab === 'refs' && (
                  <div className="video-concept-info-panel" role="tabpanel">
                    <Pages
                      items={expandedRefEntries}
                      perPage={3}
                      resetKey={expandedConcept.id}
                      label="concept references"
                      pageClassName="video-concept-list"
                      empty={<p className="video-dim">No visual references attached to this concept.</p>}
                      renderItem={(entry) => (
                        <div key={entry.key} className="video-concept-list-card">
                          <div className="video-concept-list-head">
                            <span className={`video-concept-ref-tag ${entry.isUser ? 'is-user' : ''} ${entry.planned ? 'is-planned' : ''}`}>
                              {entry.badge}
                            </span>
                            <strong>{entry.label}</strong>
                            {entry.mediaIdx !== undefined && (
                              <button
                                type="button"
                                className="video-mini-btn"
                                onClick={() => {
                                  setExpandedMediaIdx(entry.mediaIdx!);
                                  setMobileDetailPane('media');
                                }}
                              >
                                View
                              </button>
                            )}
                          </div>
                          {entry.prompt && <p className="video-concept-info-text">{entry.prompt}</p>}
                        </div>
                      )}
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <>
            {/* Mobile-only compact 3-concept tab switcher */}
            <div className="video-concepts-tabs" role="tablist" aria-label="Visual concepts">
              {options.map((c, idx) => {
                const selected = c.id === activeConceptId;
                return (
                  <Tooltip key={c.id} title={c.title} description={c.tagline}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className={`video-concepts-tab ${selected ? 'is-selected' : ''}`}
                      onClick={() => onSelectConcept(c.id)}
                    >
                      <span className="video-concepts-tab-num">{idx + 1}</span>
                      <span className="video-concepts-tab-title">{c.title}</span>
                    </button>
                  </Tooltip>
                );
              })}
            </div>

            {/* Desktop 3-column grid / Mobile active single-card stage */}
            <div className="video-concepts-grid" role="radiogroup" aria-label="Select a visual concept">
              {options.map((c, idx) => {
                const selected = c.id === activeConceptId;
                const conceptAssets = Array.isArray(c.assets) ? c.assets : [];
                const plannedRefs = Array.isArray(c.plannedRefs) ? c.plannedRefs : [];
                const isDense = conceptAssets.length > 2 || plannedRefs.length > 0;
                const taglineDesc = c.bible?.concept ? `${c.tagline}\n${c.bible.concept}` : c.tagline;

                return (
                  <div
                    key={c.id}
                    role="radio"
                    tabIndex={busyConceptAction ? -1 : 0}
                    aria-checked={selected}
                    aria-disabled={busyConceptAction || undefined}
                    aria-label={c.title}
                    className={`video-concept-card ${selected ? 'is-selected' : ''} ${busyConceptAction ? 'is-disabled' : ''}`}
                    data-dense={isDense ? 'true' : undefined}
                    onClick={() => {
                      if (!busyConceptAction) onSelectConcept(c.id);
                    }}
                    onKeyDown={(e) => {
                      if (busyConceptAction || e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectConcept(c.id);
                      }
                    }}
                  >
                    <div className="video-concept-head">
                      <span className="video-concept-index">0{idx + 1}</span>
                      <Tooltip title={c.title} description={c.tagline}>
                        <span className="video-concept-title">{c.title}</span>
                      </Tooltip>
                      <Tooltip
                        title="Expand Concept"
                        description="Inspect artwork, references, visual world & scene arcs"
                      >
                        <button
                          type="button"
                          className="video-detail-trigger video-concept-expand-btn"
                          aria-label={`Expand ${c.title}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            openExpanded(c.id, 0);
                          }}
                        >
                          <Maximize2 size={11} aria-hidden="true" />
                        </button>
                      </Tooltip>
                      <span className={`video-concept-check ${selected ? 'is-on' : ''}`} aria-hidden="true">
                        {selected && <Check size={11} />}
                      </span>
                    </div>

                    <Tooltip
                      title={`${c.title} · Shot 01`}
                      description={c.openingPrompt || 'Inspect opening scene'}
                    >
                      <button
                        type="button"
                        className="video-concept-opener video-concept-media-btn"
                        aria-label={`Inspect ${c.title} opening scene`}
                        onClick={(e) => {
                          e.stopPropagation();
                          openExpanded(c.id, 0);
                        }}
                      >
                        {c.openingFrame?.url ? (
                          <img
                            src={c.openingFrame.url}
                            alt={`${c.title} opening scene`}
                            className="video-concept-opener-img"
                          />
                        ) : (
                          <div className="video-concept-placeholder">
                            <ImageIcon size={18} aria-hidden="true" />
                          </div>
                        )}
                        <span className="video-concept-chip">SHOT 01</span>
                        {c.style && c.style !== 'auto' && (
                          <span className="video-concept-style-chip">
                            {resolveStyleLabel(c.style).toUpperCase()}
                          </span>
                        )}
                      </button>
                    </Tooltip>

                    {conceptAssets.length > 0 && (
                      <div
                        className="video-concept-refs"
                        data-count={Math.min(MAX_ASSETS, conceptAssets.length)}
                      >
                        {conceptAssets.map((ref, refIdx) => {
                          const isUserRef = Boolean(ref.userProvided || ref.source === 'uploaded');
                          return (
                            <Tooltip
                              key={ref.id}
                              title={`${assetRoleLabel(ref.role)} · ${ref.label}`}
                              description={ref.prompt || undefined}
                            >
                              <div className="video-concept-ref">
                                <button
                                  type="button"
                                  className="video-concept-ref-box video-concept-media-btn"
                                  aria-label={`Inspect ${ref.label} reference`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openExpanded(c.id, refIdx + 1);
                                  }}
                                >
                                  <img src={ref.url} alt={ref.label} className="video-concept-ref-img" />
                                  <span className={`video-ref-role-badge ${isUserRef ? 'is-user' : ''}`}>
                                    {isUserRef ? 'Yours' : assetRoleShort(ref.role)}
                                  </span>
                                </button>
                                <span className="video-concept-ref-label">{ref.label}</span>
                              </div>
                            </Tooltip>
                          );
                        })}
                      </div>
                    )}

                    {plannedRefs.length > 0 && (
                      <div className="video-concept-planned" aria-label="Additional planned references">
                        {plannedRefs.map((pr, pIdx) => (
                          <Tooltip
                            key={`${c.id}-planned-${pIdx}`}
                            title={`${assetRoleLabel(pr.role)} · ${pr.label}`}
                            description={pr.prompt}
                          >
                            <span className="video-concept-planned-chip">
                              +{assetRoleShort(pr.role)} · {pr.label}
                            </span>
                          </Tooltip>
                        ))}
                      </div>
                    )}

                    <Tooltip title={c.title} description={taglineDesc}>
                      <p className="video-concept-tagline">{c.tagline}</p>
                    </Tooltip>
                  </div>
                );
              })}
            </div>
          </>
        )}

        {/* Compact Follow-up + Approve Bar (persists across Grid and Expanded View) */}
        <form
          className="video-concepts-footer"
          onSubmit={(e) => {
            e.preventDefault();
            onIterate(editScope);
          }}
        >
          <div className="video-concepts-refine-row">
            <div className="video-concepts-scope" role="group" aria-label="Edit scope">
              <button
                type="button"
                className={`video-seg-btn ${editScope === 'single' ? 'active' : ''}`}
                aria-pressed={editScope === 'single'}
                disabled={busyConceptAction}
                onClick={() => onEditScopeChange('single')}
              >
                This
              </button>
              <button
                type="button"
                className={`video-seg-btn ${editScope === 'all' ? 'active' : ''}`}
                aria-pressed={editScope === 'all'}
                disabled={busyConceptAction}
                onClick={() => onEditScopeChange('all')}
              >
                All 3
              </button>
            </div>

            <div
              className={`studio-voice-pill-group video-style-pill-group video-concepts-style-group ${styleCount > 0 ? 'configured' : ''}`}
            >
              <Tooltip
                title={
                  styleCount === 0
                    ? editScope === 'all'
                      ? 'Visual Styles · Auto'
                      : 'Visual Style · Auto'
                    : `${styleCount > 1 ? 'Visual Styles' : 'Visual Style'} · ${styleFullLabel}`
                }
                description={styleDescription}
              >
                <button
                  type="button"
                  className={`studio-param-pill-mini video-style-trigger ${styleCount > 0 ? 'configured' : ''}`}
                  disabled={busyConceptAction}
                  onClick={onOpenStyles}
                  aria-label={`Visual styles: ${styleFullLabel}`}
                >
                  <Palette size={11} aria-hidden="true" className="video-style-trigger-icon" />
                  <span className="studio-param-pill-val">{styleLabel.toUpperCase()}</span>
                </button>
              </Tooltip>
              {styleCount > 0 && (
                <Tooltip title="Reset to Auto">
                  <button
                    type="button"
                    className="studio-voice-clear-btn video-style-clear-btn"
                    disabled={busyConceptAction}
                    onClick={onResetStyle}
                    aria-label="Reset visual styles to Auto"
                  >
                    <X size={10} aria-hidden="true" />
                  </button>
                </Tooltip>
              )}
            </div>

            <input
              type="text"
              className="video-input video-concepts-input"
              value={followUp}
              onChange={(e) => onFollowUpChange(e.target.value)}
              disabled={busyConceptAction}
              placeholder={
                freeLeft > 0
                  ? `Adjust ${editScope === 'all' ? 'all 3 concepts' : 'selected concept, refs, or Shot 1'} (${freeLeft} free left)…`
                  : `Adjust ${editScope === 'all' ? 'all 3' : 'selected'} (${formatCr(paidFollowUpCr)})…`
              }
              aria-label="Follow-up instructions for visual concepts"
            />

            <Button
              type="submit"
              variant="secondary"
              size="sm"
              disabled={busyConceptAction || !followUp.trim()}
              className="video-concepts-refine-btn"
            >
              {isConcepting ? <Loader2 size={13} className="video-spin" /> : <Send size={13} />}
              <span>{freeLeft > 0 ? 'Refine' : `Refine · ${formatCr(paidFollowUpCr)}`}</span>
            </Button>
          </div>

          <div className="video-concepts-approve-row">
            {freeLeft === 0 && (
              <span className="video-concept-paid-note" role="status">
                3 free edits used — follow-ups now cost {formatCr(VIDEO_COSTS.conceptsSingle)} (single) or{' '}
                {formatCr(VIDEO_COSTS.conceptsAll)} (all 3)
              </span>
            )}
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={busyConceptAction || !activeConceptId}
              onClick={() => onApprove((expandedConcept?.id ?? activeConceptId) ?? undefined)}
              className="video-concepts-approve-btn"
            >
              {busyApproving ? <Loader2 size={13} className="video-spin" /> : <Check size={13} />}
              <span>Storyboard · {formatCr(VIDEO_COSTS.storyboard)}</span>
            </Button>
          </div>
        </form>
      </div>
    </Modal>
  );
};
