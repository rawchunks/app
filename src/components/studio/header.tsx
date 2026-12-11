import React, { useRef } from 'react';
import { Popover } from '@/components/ui/popover';
import type { StudioController } from '@/hooks/use-studio';

export interface StudioHeaderProps {
  ctrl: StudioController;
}

export const StudioHeader: React.FC<StudioHeaderProps> = ({ ctrl }) => {
  const { state, patch, generation, options } = ctrl;
  const modelTriggerRef = useRef<HTMLButtonElement>(null);

  const availableModes = (generation?.modes ?? [])
    .filter((m) => m.id === 'turbo' || m.id === 'sft')
    .sort((a, b) => Number(b.id === 'turbo') - Number(a.id === 'turbo'));
  const activeModeObj = availableModes.find((m) => m.id === state.model);

  return (
    <>
      <div className="studio-panel-header">
        <div
          className="studio-mode-badge-switch"
          role="group"
          aria-label="Studio Flow"
          data-guide="studio.workflow"
        >
          <button
            type="button"
            className={`studio-mode-badge-btn mode-vibe ${state.studioFlow === 'vibe' ? 'active' : ''}`}
            onClick={() => patch({ studioFlow: 'vibe' })}
          >
            VIBE
          </button>
          <button
            type="button"
            className={`studio-mode-badge-btn mode-control ${state.studioFlow === 'control' ? 'active' : ''}`}
            onClick={() => patch({ studioFlow: 'control' })}
          >
            CONTROL
          </button>
        </div>

        <div className="studio-panel-header-right">
          {activeModeObj && (
            <div className="studio-model-dropdown" data-guide="studio-modes">
              <button
                ref={modelTriggerRef}
                type="button"
                className={`studio-model-trigger ${state.model === 'turbo' ? 'mode-fast' : 'mode-master'}`}
                aria-haspopup="listbox"
                aria-expanded={state.modelMenuOpen}
                onClick={() => patch({ modelMenuOpen: !state.modelMenuOpen })}
              >
                <span className="studio-model-trigger-name">{activeModeObj.label}</span>
                {typeof activeModeObj.credits === 'number' && (
                  <span className="studio-model-trigger-meta">· {activeModeObj.credits} CR</span>
                )}
                <span className="studio-model-trigger-caret">▾</span>
              </button>
              <Popover
                open={state.modelMenuOpen}
                onClose={() => patch({ modelMenuOpen: false })}
                anchorRef={modelTriggerRef}
                placement="bottom"
                align="end"
                mobileSheet
                sheetTitle="GENERATION MODE"
                guideAnchor="studio.model-menu"
                className="studio-dropdown-popover studio-model-popover"
                role="listbox"
                ariaLabel="Generation model"
                ignoreSelectors={['.guide-card', '.guide-portal-root']}
              >
                {availableModes.map((mode) => {
                  const isFast = mode.id === 'turbo';
                  const isActive = state.model === mode.id;
                  const creditTag =
                    typeof mode.credits === 'number' ? `${mode.credits} CR` : null;
                  const detailLine = [mode.description, mode.eta].filter(Boolean).join(' · ');
                  return (
                    <button
                      key={mode.id}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={`studio-model-option ${isFast ? 'mode-fast' : 'mode-master'} ${isActive ? 'selected' : ''}`}
                      onClick={() => {
                        patch({ model: mode.id, modelMenuOpen: false });
                      }}
                    >
                      <div className="studio-model-option-head">
                        <span className="studio-model-option-title">
                          {mode.label}
                          {creditTag && (
                            <span className="studio-model-option-credits"> · {creditTag}</span>
                          )}
                        </span>
                        {isActive && <span className="studio-model-option-check">✓</span>}
                      </div>
                      {detailLine && <span className="studio-model-option-sub">{detailLine}</span>}
                    </button>
                  );
                })}
              </Popover>
            </div>
          )}
        </div>
      </div>

      {options.error && <span role="alert">{options.error.message}</span>}

      {state.isVibing && state.vibeStep && (
        <div
          data-guide="studio.songwriter-progress"
          className="studio-vibe-live-banner"
          role="status"
          aria-live="polite"
        >
          <span className="studio-vibe-live-dot" />
          <span className="studio-vibe-live-text">{state.vibeStep}</span>
        </div>
      )}
    </>
  );
};
