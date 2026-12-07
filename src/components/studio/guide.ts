import { useRef } from 'react';
import { draftCanLeave, prepareViews, useGuideOwner } from '@/components/guide/owners';
import { STUDIO_P6_FOCUS_SELECTOR } from '@/components/guide/steps';
import type { StudioController, StudioModal } from '@/hooks/use-studio';

function modalForStep(id: string): StudioModal {
  if (id === 'S4' || id.startsWith('L')) return 'lyrics';
  return (
    ({
      P2: 'language',
      P3: 'duration',
      P4: 'bpm',
      P5: 'key',
      P6: 'tags',
      O1: 'voice',
      O2: 'voice',
      O3: 'voice',
      C2: 'collection',
      C5: 'cover',
    } as const)[id as 'P2'] ?? null
  );
}

export function useStudioGuide(ctrl: StudioController): void {
  const { state, patch, feedState, userAddr, openLyricsModal, switchLyricsMode } = ctrl;

  const guideView = {
    mobilePocket: state.mobilePocket,
    studioFlow: state.studioFlow,
    activeSection: state.activeSection,
    financialsOpen: state.financialsOpen,
    activeModal: state.activeModal,
    modelMenuOpen: state.modelMenuOpen,
    voiceTab: state.voiceTab,
    showNewAlbumModal: state.showNewAlbumModal,
    lyricsPaletteCategory: state.lyricsPaletteCategory,
    insertingSepIndex: state.insertingSepIndex,
    addingTagBlockId: state.addingTagBlockId,
  };
  const guideViewRef = useRef(guideView);
  guideViewRef.current = guideView;

  const guideInputs = {
    instrumental: state.instrumental,
    busy: state.isVibing || state.isRecordingVibeAudio,
    lyricsBlocks: state.lyricsBlocks,
    tracks: feedState.tracks,
    coverUrl: state.coverUrl,
    voiceSelected: Boolean(state.voiceFile || state.selectedVoiceId),
  };
  const guideInputsRef = useRef(guideInputs);
  guideInputsRef.current = guideInputs;

  useGuideOwner(
    {
      id: 'studio',
      scope: userAddr ?? 'guest',
      handles: (step) => step.owner === 'studio',
      prepare: ({ step, bind }) => {
        const id = step.id;
        if (state.isVibing || state.isRecordingVibeAudio) {
          return {
            retry: () => !guideInputsRef.current.busy,
            target: state.isVibing ? 'studio.songwriter-progress' : 'studio.vibe-audio',
            description: 'Wait for the current task to finish before changing views.',
          };
        }

        const feed = ['S8', 'O4', 'C6'].includes(id);
        const vibe = ['S2', 'V1', 'V2', 'V3', 'V4'].includes(id);
        const wantsLyrics = id === 'S4' || id.startsWith('L') || id === 'P2';
        const blockedLyrics = wantsLyrics && state.instrumental;
        const modal = blockedLyrics ? null : modalForStep(id);
        const previousModal = bind('studio.previous-modal', state.activeModal ?? 'none');
        const lyricId = ['L4', 'L5'].includes(id)
          ? bind('lyric-section', state.lyricsBlocks[0]?.id)
          : undefined;

        const nextPatch: Partial<typeof guideView> = {
          mobilePocket: feed ? 'feed' : 'create',
          modelMenuOpen: id === 'S6',
          studioFlow: id === 'S1' ? state.studioFlow : vibe ? 'vibe' : 'control',
          activeSection: ['S5', 'P3', 'P4', 'P5', 'P6', 'C2'].includes(id) ? 'params' : 'details',
          financialsOpen: id === 'C4',
          activeModal: modal,
          showNewAlbumModal: id === 'C3',
        };
        if (id === 'O1') nextPatch.voiceTab = 'saved';
        if (id === 'O2') nextPatch.voiceTab = 'upload';
        if (modal === 'lyrics') {
          if (state.activeModal !== 'lyrics') openLyricsModal();
          if (id === 'L2') nextPatch.insertingSepIndex = -1;
          if (id === 'L3') {
            nextPatch.lyricsPaletteCategory = state.lyricsPaletteCategory ?? 'structure';
          }
          if (id === 'L4' && lyricId) nextPatch.addingTagBlockId = lyricId;
          if (id === 'L5') {
            nextPatch.insertingSepIndex = null;
            nextPatch.addingTagBlockId = null;
          }
          if (id === 'L6' && state.lyricsMode !== 'raw') {
            switchLyricsMode('raw');
          } else if (['L2', 'L3', 'L4', 'L5'].includes(id) && state.lyricsMode !== 'canvas') {
            switchLyricsMode('canvas');
          }
        }

        const view = prepareViews(
          guideView,
          () => guideViewRef.current,
          {
            mobilePocket: (v) => patch({ mobilePocket: v }),
            studioFlow: (v) => patch({ studioFlow: v }),
            activeSection: (v) => patch({ activeSection: v }),
            financialsOpen: (v) => patch({ financialsOpen: v }),
            activeModal: (v) => patch({ activeModal: v }),
            modelMenuOpen: (v) => patch({ modelMenuOpen: v }),
            voiceTab: (v) => patch({ voiceTab: v }),
            showNewAlbumModal: (v) => patch({ showNewAlbumModal: v }),
            lyricsPaletteCategory: (v) => patch({ lyricsPaletteCategory: v }),
            insertingSepIndex: (v) => patch({ insertingSepIndex: v }),
            addingTagBlockId: (v) => patch({ addingTagBlockId: v }),
          },
          nextPatch,
        );

        const result = {
          ...view,
          canLeave: (next?: { id: string }) =>
            Boolean(modal && modalForStep(next?.id ?? '') === modal) || draftCanLeave('studio'),
          leave: (next?: { id: string }) => {
            if (modal && modalForStep(next?.id ?? '') === modal) return;
            if (draftCanLeave('studio')) {
              view.leave?.();
              if (guideViewRef.current.activeModal === modal && previousModal === 'none') {
                patch({ activeModal: null });
              }
            }
          },
          focus:
            id === 'S3' || id === 'V5'
              ? 'textarea'
              : id === 'P2'
                ? 'input'
                : id === 'P6'
                  ? STUDIO_P6_FOCUS_SELECTOR
                  : id === 'P5'
                    ? '.studio-param-presets-grid.keys button'
                    : id === 'L2' || id === 'L4'
                      ? '.studio-lyrics-tray-card'
                      : id === 'L5'
                        ? 'self'
                        : id === 'O1'
                          ? '.studio-voice-list button'
                          : ['P3', 'P4', 'C4', 'C3'].includes(id)
                            ? 'input'
                            : id === 'S6'
                              ? '[aria-selected="true"]'
                              : id === 'L7'
                                ? '[data-guide="lyrics.done"]'
                                : undefined,
        };

        if (blockedLyrics) {
          return {
            ...result,
            retry: () => !guideInputsRef.current.instrumental,
            target: 'studio.instrumental',
            description: 'Turn off INSTRUMENTAL to use lyrics and a vocal language.',
          };
        }
        if (id === 'O3' && !state.voiceFile && !state.selectedVoiceId) {
          return {
            ...result,
            target: 'voice.selection-status',
            focus: 'self',
            description: 'Choose a saved voice or reference recording to adjust resemblance.',
            retry: () => guideInputsRef.current.voiceSelected,
          };
        }
        if (id === 'V5') return { ...result, target: 'studio.details' };
        if (id === 'C5' && !state.coverUrl) {
          return {
            ...result,
            retry: () => Boolean(guideInputsRef.current.coverUrl),
            target: 'studio.artwork-actions',
            description: 'Choose cover artwork before opening its preview.',
          };
        }
        if (['L4', 'L5'].includes(id) && !lyricId) {
          return {
            ...result,
            retry: () => guideInputsRef.current.lyricsBlocks.length > 0,
            target: 'lyrics.add-section',
            description: 'Use ADD SECTION to write your first section.',
          };
        }
        if (['L4', 'L5'].includes(id) && !state.lyricsBlocks.some((b) => b.id === lyricId)) {
          return {
            ...result,
            target: 'lyrics.add-section',
            description: 'This section was removed. Reopen the Lyrics guide for the current canvas.',
          };
        }
        if (['L4', 'L5'].includes(id)) return { ...result, entity: lyricId };
        if (feed) {
          const trackId = bind(
            'variation',
            feedState.tracks.find((track) => track.status === 'ready' && track.song.url)?.id,
          );
          const track = feedState.tracks.find((item) => item.id === trackId);
          if (!track) {
            return {
              ...result,
              retry: () =>
                guideInputsRef.current.tracks.some((item) => item.status === 'ready' && Boolean(item.song.url)),
              target: 'studio.feed-empty',
              description: 'Your generated tracks appear here. Return to CREATE to prepare one.',
            };
          }
          return {
            ...result,
            entity: trackId,
            description:
              id === 'C6'
                ? track.song.public
                  ? 'MAKE PRIVATE hides the track’s Market listing.'
                  : 'MAKE PUBLIC mints the track if needed and lists it on Market.'
                : undefined,
          };
        }
        return result;
      },
    },
    [
      state.mobilePocket,
      state.studioFlow,
      state.activeSection,
      state.financialsOpen,
      state.activeModal,
      state.modelMenuOpen,
      state.voiceTab,
      state.showNewAlbumModal,
      state.lyricsMode,
      state.lyricsPaletteCategory,
      state.insertingSepIndex,
      state.addingTagBlockId,
      state.instrumental,
      state.isVibing,
      state.isRecordingVibeAudio,
      state.coverUrl,
      state.voiceFile,
      state.selectedVoiceId,
      state.lyricsBlocks.length,
      feedState.tracks.length,
    ],
  );
}
