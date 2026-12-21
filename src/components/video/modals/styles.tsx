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