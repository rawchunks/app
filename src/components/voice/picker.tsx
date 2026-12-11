import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Mic2,
  Pause,
  Play,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Pager } from '@/components/ui/pager';
import { Popover } from '@/components/ui/popover';
import { Slider } from '@/components/ui/slider';
import { useOptions } from '@/hooks/use-options';
import { usePager } from '@/hooks/use-pager';
import { useCoarse, useViewport } from '@/hooks/use-viewport';
import { voiceReady } from '@/hooks/use-voices';
import type { Align, Side } from '@/lib/dom/popover';
import type { Voice, VoiceDelivery } from '@/lib/schema';

export interface PickerProps {
  open: boolean;
  onClose: () => void;
  anchorRef: React.RefObject<HTMLElement | null>;
  voices: Voice[];
  selectedVoiceId: string;
  onSelect: (voiceId: string, delivery: VoiceDelivery) => void;
  onClear?: () => void;
  allowDefault?: boolean;
  placement?: Side;
  align?: Align;
  showTune?: boolean;
  pitch?: 'auto' | number;
  harmony?: boolean;
  resemblance?: number;
  onPitchChange?: (pitch: 'auto' | number) => void;
  onHarmonyChange?: (harmony: boolean) => void;
  onResemblanceChange?: (resemblance: number) => void;
  onManage?: () => void;
  onCreate?: () => void;
  manageLabel?: string;
  guideAnchor?: string;
}

function formatPitchLabel(pitch: 'auto' | number): string {
  if (pitch === 'auto') return 'AUTO';
  if (pitch === 0) return '0 ST';
  return `${pitch > 0 ? '+' : ''}${pitch} ST`;
}

export const Picker: React.FC<PickerProps> = ({
  open,
  onClose,
  anchorRef,
  voices,
  selectedVoiceId,
  onSelect,
  onClear,
  allowDefault = true,
  placement = 'bottom',
  align = 'end',
  showTune = false,
  pitch = 'auto',
  harmony = true,
  resemblance,
  onPitchChange,
  onHarmonyChange,
  onResemblanceChange,
  onManage,
  onCreate,
  manageLabel,
  guideAnchor,
}) => {
  const options = useOptions();
  const voiceParams = options.data?.voices?.parameters;
  const pitchMin = voiceParams?.pitch?.min ?? -12;
  const pitchMax = voiceParams?.pitch?.max ?? 12;
  const pitchStep = voiceParams?.pitch?.step ?? 1;
  const resMin = voiceParams?.resemblance?.min ?? 0;
  const resMax = voiceParams?.resemblance?.max ?? 1;
  const resStep = voiceParams?.resemblance?.step ?? 0.05;
  const resDefault = voiceParams?.resemblance?.default ?? 0.7;
  const effectiveResemblance = typeof resemblance === 'number' ? resemblance : resDefault;

  const { width: viewportWidth, height: viewportHeight } = useViewport();
  const isCoarse = useCoarse();
  const isSheet = viewportWidth <= 768 && (isCoarse || viewportWidth <= 640);
  const isShort = viewportHeight <= 680;

  const [tuneOpen, setTuneOpen] = useState(true);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const readyVoices = useMemo(
    () => voices.filter((v) => voiceReady(v, 'instant') || voiceReady(v, 'trained')),
    [voices],
  );

  const selectedVoice = useMemo(
    () => readyVoices.find((v) => v.id === selectedVoiceId) ?? null,
    [readyVoices, selectedVoiceId],
  );
  const isSelectedHd = Boolean(selectedVoice && voiceReady(selectedVoice, 'trained'));

  const perPage = isSheet ? 2 : isShort ? 3 : 3;
  const pager = usePager(readyVoices, perPage, `${open}:${readyVoices.length}`);

  const stopPreview = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    setPlayingId(null);
  }, []);

  useEffect(() => {
    if (!open) stopPreview();
  }, [open, stopPreview]);

  useEffect(() => () => stopPreview(), [stopPreview]);

  const togglePlay = useCallback(
    (voice: Voice) => {
      const url = voice.clean_sample_url || voice.sample_url;
      if (!url) return;
      if (playingId === voice.id && audioRef.current) {
        stopPreview();
        return;
      }
      stopPreview();
      const el = new Audio(url);
      audioRef.current = el;
      setPlayingId(voice.id);
      const finish = () => {
        if (audioRef.current === el) {
          audioRef.current = null;
          setPlayingId(null);
        }
      };
      el.onended = finish;
      el.onerror = finish;
      void el.play().catch(finish);
    },
    [playingId, stopPreview],
  );

  const stepPitch = (delta: number) => {
    if (!onPitchChange) return;
    const base = pitch === 'auto' ? 0 : pitch;
    const next = Math.max(pitchMin, Math.min(pitchMax, base + delta * pitchStep));
    onPitchChange(next);
  };

  const handleManageClick = () => {
    stopPreview();
    onClose();
    if (readyVoices.length === 0 && onCreate) {
      onCreate();
      return;
    }
    onManage?.();
  };

  const footerLabel =
    manageLabel ?? (readyVoices.length === 0 && onCreate ? '+ NEW VOICE' : '+ MANAGE VOICES');

  return (
    <Popover
      open={open}
      onClose={onClose}
      anchorRef={anchorRef}
      placement={placement}
      align={align}
      mobileSheet
      className="voice-picker-popover"
      role="listbox"
      ariaLabel="Select voice"
      guideAnchor={guideAnchor}
    >
      <div className="voice-picker-head">
        <span className="voice-picker-title">
          <Mic2 size={12} aria-hidden="true" />
          <span>VOICE</span>
        </span>
        <div className="voice-picker-head-actions">
          {selectedVoice && onClear && (
            <button
              type="button"
              className="voice-picker-clear-btn"
              aria-label="Clear selected voice"
              onClick={() => {
                onClear();
                if (!isSheet) onClose();
              }}
            >
              CLEAR
            </button>
          )}
          {!isSheet && pager.totalPages > 1 && (
            <Pager
              page={pager.page}
              totalPages={pager.totalPages}
              onPageChange={pager.setPage}
              label="voices"
            />
          )}
          {isSheet && (
            <button
              type="button"
              className="voice-picker-close"
              aria-label="Close voice picker"
              onClick={onClose}
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      <div className="voice-picker-rows" data-guide="voice.saved-list">
        {allowDefault && (
          <>
            <div className={`voice-picker-row is-default-row ${!selectedVoice ? 'active' : ''}`}>
              <span className="voice-picker-play is-default" aria-hidden="true">
                <Sparkles size={11} />
              </span>
              <button
                type="button"
                role="option"
                aria-selected={!selectedVoice}
                className="voice-picker-select"
                onClick={() => {
                  onClear?.();
                  if (!isSheet || !showTune) onClose();
                }}
              >
                <span className="voice-picker-name">DEFAULT</span>
                <span className="voice-picker-meta">
                  <span className="voice-picker-auto">No custom voice</span>
                  {!selectedVoice && <span className="voice-picker-check">✓</span>}
                </span>
              </button>
            </div>
            <div className="voice-picker-section-divider" aria-hidden="true">
              <span>MY VOICES</span>
            </div>
          </>
        )}

        {readyVoices.length === 0 ? (
          <div className="picker-status-box">
            <span className="picker-status-title">NO VOICES YET</span>
            <span className="picker-status-desc">
              Add a vocal profile to sing with your own or authorized voices.
            </span>
          </div>
        ) : (
          pager.items.map((voice) => {
            const isSel = selectedVoice?.id === voice.id;
            const isHd = voiceReady(voice, 'trained');
            const isPlaying = playingId === voice.id;
            const hasPreview = Boolean(voice.clean_sample_url || voice.sample_url);

            return (
              <div key={voice.id} className={`voice-picker-row ${isSel ? 'active' : ''}`}>
                <button
                  type="button"
                  className={`voice-picker-play ${isPlaying ? 'playing' : ''}`}
                  disabled={!hasPreview}
                  aria-label={isPlaying ? `Pause ${voice.name}` : `Play ${voice.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    togglePlay(voice);
                  }}
                >
                  {isPlaying ? <Pause size={11} /> : <Play size={11} />}
                </button>
                <button
                  type="button"
                  role="option"
                  aria-selected={isSel}
                  className="voice-picker-select"
                  onClick={() => {
                    onSelect(voice.id, isHd ? 'trained' : 'instant');
                    if (!showTune) onClose();
                  }}
                >
                  <span className="voice-picker-name">{voice.name}</span>
                  <span className="voice-picker-meta">
                    {isHd && <span className="voice-hd-pill">HD</span>}
                    {isSel && <span className="voice-picker-check">✓</span>}
                  </span>
                </button>
              </div>
            );
          })
        )}
      </div>

      {isSheet && readyVoices.length > 0 && pager.totalPages > 1 && (
        <div className="voice-picker-pager-row">
          <span>{readyVoices.length} READY VOICES</span>
          <Pager
            page={pager.page}
            totalPages={pager.totalPages}
            onPageChange={pager.setPage}
            label="voices"
          />
        </div>
      )}

      {showTune && selectedVoice && (
        <div className="voice-picker-tune" data-guide="voice.selection-status">
          <button
            type="button"
            className="voice-picker-tune-toggle"
            aria-expanded={tuneOpen}
            onClick={() => setTuneOpen((prev) => !prev)}
          >
            <span className="voice-picker-tune-label">
              <SlidersHorizontal size={11} aria-hidden="true" />
              <span>TUNE</span>
            </span>
            {tuneOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>

          {tuneOpen && (
            <div className="voice-picker-tune-body">
              <div className="voice-picker-tune-row">
                <div className="voice-pitch-group">
                  <span className="voice-pitch-lbl">PITCH</span>
                  <div className="voice-pitch-stepper">
                    <button
                      type="button"
                      className="voice-pitch-btn"
                      aria-label="Lower pitch"
                      onClick={() => stepPitch(-1)}
                    >
                      −
                    </button>
                    <button
                      type="button"
                      className={`voice-pitch-val ${pitch === 'auto' ? 'is-auto' : ''}`}
                      aria-label="Toggle auto pitch"
                      onClick={() => onPitchChange?.(pitch === 'auto' ? 0 : 'auto')}
                    >
                      {formatPitchLabel(pitch)}
                    </button>
                    <button
                      type="button"
                      className="voice-pitch-btn"
                      aria-label="Raise pitch"
                      onClick={() => stepPitch(1)}
                    >
                      +
                    </button>
                  </div>
                </div>

                <div className="voice-pitch-group">
                  <span className="voice-pitch-lbl">HARMONY</span>
                  <button
                    type="button"
                    className={`voice-seg-btn ${harmony ? 'active' : ''}`}
                    aria-pressed={harmony}
                    onClick={() => onHarmonyChange?.(!harmony)}
                  >
                    {harmony ? 'ON' : 'OFF'}
                  </button>
                </div>
              </div>

              {isSelectedHd && onResemblanceChange && (
                <div className="voice-picker-resemblance-row" data-guide="voice.resemblance">
                  <span className="voice-pitch-lbl">RESEMBLANCE</span>
                  <div className="voice-picker-resemblance-slider">
                    <Slider
                      min={resMin}
                      max={resMax}
                      step={resStep}
                      value={effectiveResemblance}
                      defaultValue={resDefault}
                      ariaLabel="Voice resemblance"
                      ariaValueText={`${Math.round(effectiveResemblance * 100)} percent resemblance`}
                      onChange={(val) => onResemblanceChange(Number(val.toFixed(2)))}
                    />
                  </div>
                  <span className="voice-picker-resemblance-val">
                    {Math.round(effectiveResemblance * 100)}%
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {(onManage || onCreate || isSheet) && (
        <div className="voice-picker-footer">
          {(onManage || onCreate) && (
            <button
              type="button"
              className="voice-picker-manage"
              onClick={handleManageClick}
            >
              <span>{footerLabel}</span>
              {!isSheet && <ArrowRight size={12} aria-hidden="true" />}
            </button>
          )}
          {isSheet && (
            <Button variant="primary" size="sm" className="btn-solid" onClick={onClose}>
              DONE
            </Button>
          )}
        </div>
      )}
    </Popover>
  );
};
