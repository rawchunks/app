import React from 'react';
import { Report } from '@/components/songs/check';
import { GenresModal } from '@/components/songs/genres';
import { Languages } from '@/components/songs/languages';
import { PublishModal } from '@/components/songs/publish';
import { StudioCollectionModals } from '@/components/studio/collection';
import { StudioControl } from '@/components/studio/control';
import { StudioFeed } from '@/components/studio/feed';
import { useStudioGuide } from '@/components/studio/guide';
import { StudioHeader } from '@/components/studio/header';
import { StudioLyricsModal } from '@/components/studio/lyrics';
import { StudioParamsModals } from '@/components/studio/params';
import { StudioVibe } from '@/components/studio/vibe';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { useStudio } from '@/hooks/use-studio';
import { address as formatAddress } from '@/lib/format';
import type { Song } from '@/lib/schema';

export interface Props {
  onEditSong?: (song: Song, initialSelection?: { start: number; end: number }) => void;
  className?: string;
}

export const Studio: React.FC<Props> = ({ onEditSong, className = '' }) => {
  const ctrl = useStudio();
  useStudioGuide(ctrl);

  const {
    state,
    patch,
    dispatch,
    feedState,
    generation,
    readAddress,
    albums,
    togglePublic,
    publicPending,
    canSubmitGeneration,
    canSubmitVibe,
    generateCostLabel,
    tagLimits,
    handleVibe,
    handleGenerate,
  } = ctrl;

  const updateTags =
    (field: 'activeGenres' | 'activeProduction' | 'activeMoods' | 'activeVocals') =>
    (next: React.SetStateAction<string[]>) => {
      dispatch({
        type: 'updateField',
        field,
        updater: (prev: string[]) => (typeof next === 'function' ? next(prev) : next),
      });
    };

  const tagConfig =
    state.tagDimension === 'genres'
      ? {
          title: `GENRES (${state.activeGenres.length}/${tagLimits.genres})`,
          categories: generation?.genres ?? [],
          selected: state.activeGenres,
          onChange: updateTags('activeGenres'),
          maxTotal: tagLimits.genres,
          isSegmented: false,
        }
      : state.tagDimension === 'production'
        ? {
            title: `PRODUCTION (${state.activeProduction.length}/${tagLimits.production})`,
            categories: generation?.production ?? [],
            selected: state.activeProduction,
            onChange: updateTags('activeProduction'),
            maxTotal: tagLimits.production,
            isSegmented: true,
          }
        : state.tagDimension === 'mood'
          ? {
              title: `MOOD (${state.activeMoods.length}/${tagLimits.mood})`,
              categories: generation?.moods ?? [],
              selected: state.activeMoods,
              onChange: updateTags('activeMoods'),
              maxTotal: tagLimits.mood,
              isSegmented: false,
            }
          : {
              title: `VOCAL (${state.activeVocals.length}/${tagLimits.vocal})`,
              categories: generation?.vocals ?? [],
              selected: state.activeVocals,
              onChange: updateTags('activeVocals'),
              maxTotal: tagLimits.vocal,
              isSegmented: true,
            };

  return (
    <div className={`studio-container ${className}`} data-pocket={state.mobilePocket}>
      <nav className="studio-mobile-switcher" aria-label="Studio workspace view">
        <button
          type="button"
          className={`studio-mobile-switch-btn ${state.mobilePocket === 'create' ? 'active' : ''}`}
          aria-pressed={state.mobilePocket === 'create'}
          onClick={() => patch({ mobilePocket: 'create' })}
        >
          CREATE
        </button>
        <button
          type="button"
          className={`studio-mobile-switch-btn ${state.mobilePocket === 'feed' ? 'active' : ''}`}
          aria-pressed={state.mobilePocket === 'feed'}
          onClick={() => patch({ mobilePocket: 'feed' })}
        >
          TAKES ({feedState.tracks.length})
        </button>
      </nav>

      <div className="studio-panel-config panel">
        <StudioHeader ctrl={ctrl} />

        <div className="studio-accordion">
          {state.studioFlow === 'vibe' ? <StudioVibe ctrl={ctrl} /> : <StudioControl ctrl={ctrl} />}
        </div>

        <div
          className="studio-main-action-wrap"
          role="group"
          aria-label={state.studioFlow === 'vibe' ? 'VIBE' : 'GENERATE'}
          tabIndex={-1}
        >
          {state.studioFlow === 'vibe' ? (
            <Button
              variant="primary"
              size="lg"
              disabled={state.isVibing || !canSubmitVibe}
              onClick={() => void handleVibe()}
              data-guide="studio.vibe-submit"
              className="studio-generate-btn studio-vibe-btn"
            >
              {state.isVibing ? 'VIBING...' : 'VIBE'}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="lg"
              disabled={
                state.isSubmitting ||
                state.isVibing ||
                !canSubmitGeneration ||
                !generation ||
                !state.model
              }
              onClick={() => void handleGenerate()}
              data-guide="studio.generate"
              className="studio-generate-btn"
            >
              <span>{state.isVibing ? 'VIBING...' : 'GENERATE'}</span>
              {!state.isVibing && generateCostLabel && (
                <span className="studio-generate-cost">· {generateCostLabel}</span>
              )}
            </Button>
          )}
        </div>
      </div>

      <StudioFeed ctrl={ctrl} onEditSong={onEditSong} />

      <StudioCollectionModals ctrl={ctrl} />
      <StudioParamsModals ctrl={ctrl} />

      <Languages
        isOpen={state.activeModal === 'language'}
        onClose={() => patch({ activeModal: null })}
        value={state.selectedLanguage}
        onChange={(lang) => patch({ selectedLanguage: lang })}
        languages={generation?.languages}
        allowAuto={true}
      />

      <StudioLyricsModal ctrl={ctrl} />

      <GenresModal
        guideOwner="studio"
        guideAnchor="studio.tags-editor"
        isOpen={state.activeModal === 'tags'}
        onClose={() => patch({ activeModal: null })}
        title={tagConfig.title}
        categories={tagConfig.categories}
        selected={tagConfig.selected}
        onChange={tagConfig.onChange}
        maxTotal={tagConfig.maxTotal}
        isSegmented={tagConfig.isSegmented}
      />

      <Modal
        guideOwner="studio"
        guideAnchor="studio.cover-preview"
        isOpen={state.activeModal === 'cover' && Boolean(state.coverUrl)}
        onClose={() => patch({ activeModal: null })}
        title={state.title.trim() || 'COVER ART'}
        size="sm"
      >
        {state.coverUrl && (
          <img
            src={state.coverUrl}
            alt={state.title.trim() || 'Cover art'}
            className="studio-cover-expanded-img"
          />
        )}
      </Modal>

      <PublishModal
        isOpen={Boolean(state.publishConfirmSong)}
        onClose={() => patch({ publishConfirmSong: null })}
        song={state.publishConfirmSong}
        activeAddress={readAddress}
        formattedAddress={readAddress ? formatAddress(readAddress) : undefined}
        albums={albums}
        onConfirm={async (song: Song) => {
          const updated = await togglePublic(song);
          return Boolean(updated && updated.public);
        }}
        onEditSection={
          onEditSong
            ? (target, range) => {
                patch({ publishConfirmSong: null });
                onEditSong(target, range);
              }
            : undefined
        }
        pending={Boolean(publicPending)}
      />

      <Report
        isOpen={Boolean(state.checkReportSong)}
        onClose={() => patch({ checkReportSong: null })}
        song={state.checkReportSong}
        onEditSection={
          onEditSong
            ? (target, range) => {
                patch({ checkReportSong: null });
                onEditSong(target, range);
              }
            : undefined
        }
      />
    </div>
  );
};
