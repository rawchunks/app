import React from 'react';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Tooltip } from '@/components/ui/tooltip';
import type { StudioController } from '@/hooks/use-studio';

export interface StudioParamsModalsProps {
  ctrl: StudioController;
}

export const StudioParamsModals: React.FC<StudioParamsModalsProps> = ({ ctrl }) => {
  const {
    state,
    patch,
    generation,
    durationMin,
    durationMax,
    durationDefault,
    bpmMin,
    bpmMax,
    bpmStep,
  } = ctrl;

  return (
    <>
      {/* Duration Modal */}
      <Modal
        guideOwner="studio"
        guideAnchor="studio.duration-editor"
        isOpen={state.activeModal === 'duration'}
        onClose={() => patch({ activeModal: null })}
        title="DURATION"
      >
        <div className="studio-param-modal-content">
          <div className="studio-param-presets-grid">
            {(generation?.durationPresets ?? []).map((p) => (
              <Tooltip key={p.val} title={p.label} description={p.desc}>
                <Button
                  variant={state.audioDurationSeconds === p.val ? 'primary' : 'ghost'}
                  size="sm"
                  onClick={() => patch({ audioDurationSeconds: p.val })}
                >
                  {p.label}
                </Button>
              </Tooltip>
            ))}
          </div>

          <div className="studio-param-slider-wrap">
            <div className="studio-field-label">
              <span>DURATION</span>
              <span className="studio-highlight">
                {state.audioDurationSeconds ? `${state.audioDurationSeconds}s` : `${durationDefault}s`}
              </span>
            </div>
            <input
              type="range"
              aria-label="Track duration in seconds"
              min={durationMin}
              max={durationMax}
              step={5}
              value={state.audioDurationSeconds ?? durationDefault}
              onChange={(e) => patch({ audioDurationSeconds: parseInt(e.target.value, 10) })}
              className="cyber-slider"
            />
          </div>

          <div className="studio-param-actions-row">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => patch({ audioDurationSeconds: null, activeModal: null })}
            >
              RESET
            </Button>
            <Button variant="primary" size="sm" onClick={() => patch({ activeModal: null })}>
              DONE
            </Button>
          </div>
        </div>
      </Modal>

      {/* BPM / Tempo & Meter Modal */}
      <Modal
        guideOwner="studio"
        guideAnchor="studio.tempo-editor"
        isOpen={state.activeModal === 'bpm'}
        onClose={() => patch({ activeModal: null })}
        title="TEMPO & METER"
      >
        <div className="studio-param-modal-content">
          <div className="studio-field-label">TEMPO PRESETS</div>
          <div className="studio-param-presets-grid">
            {(generation?.tempoPresets ?? []).map((p) => (
              <Tooltip key={p.val} title={p.label} description={p.desc}>
                <Button
                  variant={state.bpm === p.val ? 'primary' : 'ghost'}
                  size="sm"
                  onClick={() => patch({ bpm: p.val })}
                >
                  {p.label}
                </Button>
              </Tooltip>
            ))}
          </div>

          <div className="studio-param-slider-wrap">
            <div className="studio-field-label">
              <span>TEMPO</span>
              <span className="studio-highlight">{state.bpm ? `${state.bpm} BPM` : 'AUTO'}</span>
            </div>
            <input
              type="range"
              aria-label="Tempo in BPM"
              min={bpmMin}
              max={bpmMax}
              step={bpmStep}
              value={state.bpm ?? 120}
              onChange={(e) => patch({ bpm: parseInt(e.target.value, 10) })}
              className="cyber-slider"
            />
          </div>

          <div className="studio-field-label studio-field-label-spaced">TIME SIGNATURE</div>
          <div className="studio-param-presets-grid meter">
            {(generation?.timeSignatures ?? []).map((ts) => (
              <Tooltip key={ts.id} title={ts.label} description={ts.desc}>
                <Button
                  variant={state.timeSignature === ts.id ? 'primary' : 'ghost'}
                  size="sm"
                  onClick={() =>
                    patch({ timeSignature: state.timeSignature === ts.id ? null : ts.id })
                  }
                >
                  {ts.label}
                </Button>
              </Tooltip>
            ))}
          </div>

          <div className="studio-param-actions-row">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => patch({ bpm: null, timeSignature: null, activeModal: null })}
            >
              AUTO
            </Button>
            <Button variant="primary" size="sm" onClick={() => patch({ activeModal: null })}>
              DONE
            </Button>
          </div>
        </div>
      </Modal>

      {/* Key & Scale Modal */}
      <Modal
        guideOwner="studio"
        guideAnchor="studio.key-editor"
        isOpen={state.activeModal === 'key'}
        onClose={() => patch({ activeModal: null })}
        title="KEY & SCALE"
      >
        <div className="studio-param-modal-content">
          <div className="studio-field-label">ROOT</div>
          <div className="studio-param-presets-grid keys">
            {(generation?.roots ?? []).map((n) => (
              <Button
                key={n}
                variant={state.selectedRootNote === n ? 'primary' : 'ghost'}
                size="sm"
                onClick={() =>
                  patch({
                    selectedRootNote: n,
                    keyScale: `${n} ${state.selectedScaleMode}`,
                  })
                }
              >
                {n}
              </Button>
            ))}
          </div>

          <div className="studio-field-label studio-field-label-spaced">SCALE</div>
          <div className="studio-param-presets-grid">
            {(generation?.scales ?? []).map((m) => (
              <Tooltip key={m.id} title={m.label.toUpperCase()} description={m.desc}>
                <Button
                  variant={state.selectedScaleMode === m.id ? 'primary' : 'ghost'}
                  size="sm"
                  onClick={() =>
                    patch({
                      selectedScaleMode: m.id,
                      ...(state.selectedRootNote
                        ? { keyScale: `${state.selectedRootNote} ${m.id}` }
                        : {}),
                    })
                  }
                >
                  {m.label.toUpperCase()}
                </Button>
              </Tooltip>
            ))}
          </div>

          <div className="studio-param-slider-wrap">
            <div className="studio-field-label">
              <span>KEY</span>
              <span className="studio-highlight">
                {state.keyScale ? state.keyScale.toUpperCase() : 'AUTO'}
              </span>
            </div>
          </div>

          <div className="studio-param-actions-row">
            <Button
              variant="ghost"
              size="sm"
              onClick={() =>
                patch({ selectedRootNote: '', keyScale: '', activeModal: null })
              }
            >
              AUTO
            </Button>
            <Button variant="primary" size="sm" onClick={() => patch({ activeModal: null })}>
              DONE
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
};
