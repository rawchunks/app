import React, { useEffect, useMemo, useState } from 'react';
import { Check, Sparkles, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Tooltip } from '@/components/ui/tooltip';
import { useOptions, type TagCategory, type TagItem } from '@/hooks/use-options';

const AUTO_STYLE = 'auto';
export const MAX_CONCEPT_STYLES = 3;
const AUTO_DESC_MULTI = 'Director chooses all 3 visual worlds freely from your song.';
const AUTO_DESC_SINGLE = 'Director chooses the visual world freely from your song.';

export interface StyleMeta {
  id: string;
  label: string;
  desc: string;
  categoryLabel?: string;
}

export interface StyleSummary {
  count: number;
  label: string;
  fullLabel: string;
  description: string;
}

export function findStyleMeta(categories: TagCategory[] | undefined, styleId: string | undefined): StyleMeta {
  if (!styleId || styleId === AUTO_STYLE) {
    return { id: AUTO_STYLE, label: 'Auto', desc: AUTO_DESC_SINGLE };
  }
  for (const cat of categories ?? []) {
    const hit = cat.tags.find((t) => t.id === styleId);
    if (hit) {
      return { id: hit.id, label: hit.label, desc: hit.desc, categoryLabel: cat.label };
    }
  }
  return { id: styleId, label: styleId, desc: '' };
}

export function summarizeStyleSelection(
  categories: TagCategory[] | undefined,
  styles: readonly string[],
  maxSelect = MAX_CONCEPT_STYLES,
): StyleSummary {
  const clean = styles.filter((s) => Boolean(s) && s !== AUTO_STYLE).slice(0, maxSelect);
  if (clean.length === 0) {
    return {
      count: 0,
      label: 'Auto',
      fullLabel: 'Auto',
      description: maxSelect > 1 ? AUTO_DESC_MULTI : AUTO_DESC_SINGLE,
    };
  }
  const metas = clean.map((id) => findStyleMeta(categories, id));
  const fullLabel = metas.map((m) => m.label).join(' · ');
  if (metas.length === 1) {
    return {
      count: 1,
      label: metas[0].label,
      fullLabel,
      description:
        maxSelect > 1
          ? `Concept 01: ${metas[0].label} · Concepts 02–03: Auto`
          : metas[0].desc || `Visual style: ${metas[0].label}`,
    };
  }
  if (metas.length === 2) {
    return {
      count: 2,
      label: `${metas[0].label} +1`,
      fullLabel,
      description: `01: ${metas[0].label} · 02: ${metas[1].label} · 03: Auto`,
    };
  }
  return {
    count: metas.length,
    label: `${metas.length} styles`,
    fullLabel,
    description: metas.map((m, idx) => `0${idx + 1}: ${m.label}`).join(' · '),
  };
}

export interface StylesModalProps {
  isOpen: boolean;
  onClose: () => void;
  values: string[];
  maxSelect?: number;
  onChange: (nextStyles: string[]) => void;
}

export const StylesModal: React.FC<StylesModalProps> = ({
  isOpen,
  onClose,
  values,
  maxSelect = MAX_CONCEPT_STYLES,
  onChange,
}) => {
  const { data: optionsData } = useOptions();
  const categories = useMemo(() => optionsData?.video?.styles ?? [], [optionsData?.video?.styles]);
  const selectedIds = useMemo(
    () => values.filter((v) => Boolean(v) && v !== AUTO_STYLE).slice(0, maxSelect),
    [values, maxSelect],
  );
  const isAuto = selectedIds.length === 0;
  const isMulti = maxSelect > 1;
  const autoDesc = isMulti ? AUTO_DESC_MULTI : AUTO_DESC_SINGLE;

  const [expandedCatId, setExpandedCatId] = useState<string | null>(null);
  const [hoveredItem, setHoveredItem] = useState<{ label: string; desc: string; category?: string } | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setExpandedCatId(null);
      setHoveredItem(null);
      return;
    }
    if (selectedIds.length > 0) {
      const lastId = selectedIds[selectedIds.length - 1];
      const owner = categories.find((c) => c.tags.some((t) => t.id === lastId));
      setExpandedCatId(owner?.id ?? null);
    } else {
      setExpandedCatId(null);
    }
  }, [isOpen, categories]);

  const expandedCategory = useMemo(
    () => categories.find((c) => c.id === expandedCatId) ?? null,
    [categories, expandedCatId],
  );

  const summary = useMemo(
    () => summarizeStyleSelection(categories, selectedIds, maxSelect),
    [categories, selectedIds, maxSelect],
  );

  const selectedMetas = useMemo(
    () => selectedIds.map((id) => findStyleMeta(categories, id)),
    [categories, selectedIds],
  );

  const preview = useMemo(() => {
    if (hoveredItem) return hoveredItem;
    if (selectedMetas.length === 1) {
      return {
        label: selectedMetas[0].label,
        desc: selectedMetas[0].desc,
        category: selectedMetas[0].categoryLabel,
      };
    }
    if (selectedMetas.length > 1) {
      return {
        label: summary.fullLabel,
        desc: summary.description,
      };
    }
    if (expandedCategory) {
      return {
        label: expandedCategory.label,
        desc: expandedCategory.desc,
      };
    }
    return {
      label: 'Auto · Director Choice',
      desc: autoDesc,
    };
  }, [hoveredItem, selectedMetas, summary, expandedCategory, autoDesc]);

  const handleClose = () => {
    setExpandedCatId(null);
    setHoveredItem(null);
    onClose();
  };

  const handleSelectAuto = () => {
    onChange([]);
    setExpandedCatId(null);
    setHoveredItem(null);
  };

  const handleToggleStyle = (tag: TagItem, cat: TagCategory) => {
    setHoveredItem({ label: tag.label, desc: tag.desc, category: cat.label });
    const existingIdx = selectedIds.indexOf(tag.id);
    if (existingIdx >= 0) {
      onChange(selectedIds.filter((id) => id !== tag.id));
      return;
    }
    if (!isMulti) {
      onChange([tag.id]);
      return;
    }
    if (selectedIds.length >= maxSelect) return;
    onChange([...selectedIds, tag.id]);
  };

  const handleRemoveSlot = (idToRemove: string) => {
    onChange(selectedIds.filter((id) => id !== idToRemove));
  };

  const modalTitle = isAuto
    ? isMulti
      ? 'VISUAL STYLES · AUTO'
      : 'VISUAL STYLE · AUTO'
    : isMulti
      ? `VISUAL STYLES · ${selectedIds.length}/${maxSelect}`
      : `VISUAL STYLE · ${selectedMetas[0]?.label.toUpperCase() ?? 'AUTO'}`;

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      title={modalTitle}
      size="md"
      className="video-styles-modal"
    >
      <div className="studio-param-modal-content studio-tags-expanding-modal video-styles-body">
        <button
          type="button"
          className={`video-style-auto-btn ${isAuto ? 'is-active' : ''}`}
          aria-pressed={isAuto}
          onClick={handleSelectAuto}
          onMouseEnter={() => setHoveredItem({ label: 'Auto · Director Choice', desc: autoDesc })}
          onMouseLeave={() => setHoveredItem(null)}
        >
          <span className="video-style-auto-head">
            <span className="video-style-auto-title">
              <Sparkles size={12} aria-hidden="true" />
              <span>AUTO · DIRECTOR CHOICE</span>
            </span>
            <span className={`video-style-auto-check ${isAuto ? 'is-on' : ''}`} aria-hidden="true">
              {isAuto && <Check size={11} />}
            </span>
          </span>
          <span className="video-style-auto-sub">{autoDesc}</span>
        </button>

        {isMulti && (
          <div className="video-style-slots" role="group" aria-label="Concept style slots">
            {[0, 1, 2].map((slotIdx) => {
              const meta = selectedMetas[slotIdx] ?? null;
              return meta ? (
                <button
                  key={`slot-${slotIdx}`}
                  type="button"
                  className="video-style-slot is-filled"
                  onClick={() => handleRemoveSlot(meta.id)}
                  onMouseEnter={() =>
                    setHoveredItem({ label: meta.label, desc: meta.desc, category: meta.categoryLabel })
                  }
                  onMouseLeave={() => setHoveredItem(null)}
                  aria-label={`Remove ${meta.label} from Concept 0${slotIdx + 1}`}
                >
                  <span className="video-style-slot-num">0{slotIdx + 1}</span>
                  <span className="video-style-slot-name">{meta.label.toUpperCase()}</span>
                  <X size={10} aria-hidden="true" className="video-style-slot-x" />
                </button>
              ) : (
                <div key={`slot-${slotIdx}`} className="video-style-slot is-auto" aria-label={`Concept 0${slotIdx + 1}: Auto`}>
                  <span className="video-style-slot-num">0{slotIdx + 1}</span>
                  <span className="video-style-slot-name">AUTO</span>
                </div>
              );
            })}
          </div>
        )}

        <div className="studio-tags-core-tabs cols-3" role="group" aria-label="Visual style categories">
          {categories.map((cat) => {
            const isExpanded = expandedCatId === cat.id;
            const catCount = cat.tags.filter((t) => selectedIds.includes(t.id)).length;
            return (
              <Tooltip key={cat.id} title={cat.label} description={cat.desc}>
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  className={`studio-tags-core-pill video-style-cat-pill ${isExpanded ? 'expanded' : ''} ${catCount > 0 ? 'has-selection' : ''}`}
                  onClick={() => setExpandedCatId(isExpanded ? null : cat.id)}
                  onMouseEnter={() => setHoveredItem({ label: cat.label, desc: cat.desc })}
                  onMouseLeave={() => setHoveredItem(null)}
                >
                  <span className="studio-tags-core-title">{cat.label.toUpperCase()}</span>
                  {catCount > 0 && <span className="studio-tags-core-badge">{catCount}</span>}
                  <span className="studio-tags-core-chevron" aria-hidden="true">
                    {isExpanded ? '▲' : '▼'}
                  </span>
                </button>
              </Tooltip>
            );
          })}
        </div>

        {expandedCategory && (
          <div
            className="studio-tags-sub-grid video-styles-sub-grid"
            role={isMulti ? 'group' : 'radiogroup'}
            aria-label={`${expandedCategory.label} styles`}
          >
            {expandedCategory.tags.map((tag) => {
              const slotIdx = selectedIds.indexOf(tag.id);
              const isSelected = slotIdx >= 0;
              const isLimitReached = isMulti && !isSelected && selectedIds.length >= maxSelect;
              return (
                <Tooltip
                  key={tag.id}
                  title={tag.label}
                  description={
                    isLimitReached ? `Up to ${maxSelect} styles selected — click a slot above to swap` : tag.desc
                  }
                >
                  <button
                    type="button"
                    role={isMulti ? 'checkbox' : 'radio'}
                    aria-checked={isSelected}
                    disabled={isLimitReached}
                    className={`studio-tags-sub-chip video-style-chip ${isSelected ? 'active' : ''}`}
                    onClick={() => handleToggleStyle(tag, expandedCategory)}
                    onMouseEnter={() =>
                      setHoveredItem({ label: tag.label, desc: tag.desc, category: expandedCategory.label })
                    }
                    onMouseLeave={() => setHoveredItem(null)}
                    onFocus={() =>
                      setHoveredItem({ label: tag.label, desc: tag.desc, category: expandedCategory.label })
                    }
                  >
                    <span className="studio-tags-sub-chip-label">{tag.label.toUpperCase()}</span>
                    {isSelected && (
                      <span className="studio-tags-sub-chip-check">{isMulti ? slotIdx + 1 : '✓'}</span>
                    )}
                  </button>
                </Tooltip>
              );
            })}
          </div>
        )}

        <div className="video-style-preview-strip" aria-live="polite">
          <span className="video-style-preview-head">
            {preview.category ? `${preview.category.toUpperCase()} · ` : ''}
            {preview.label.toUpperCase()}
          </span>
          <p className="video-style-preview-desc">{preview.desc}</p>
        </div>

        <div className="studio-param-actions-row">
          <Button variant="ghost" size="sm" disabled={isAuto} onClick={handleSelectAuto}>
            AUTO
          </Button>
          <Button variant="primary" size="sm" onClick={handleClose}>
            DONE
          </Button>
        </div>
      </div>
    </Modal>
  );
};
