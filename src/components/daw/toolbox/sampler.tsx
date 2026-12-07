import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Mic,
  Plus,
  RefreshCw,
  Scissors,
  Square,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { useDawStore } from '@/lib/daw/store';
import type { DAWClip, DAWTrack } from '@/lib/daw/types';
import { dawEngine } from '@/lib/daw/engine';
import { decodeAudioFile, extractPeaksFromBuffer } from '@/lib/audio/peaks';
import { uploadWav } from '@/lib/api/editing';
import { formatTrackBadgeCode, getStemColor } from '@/lib/daw/palette';
import { readTheme } from '@/lib/theme';
import { useMobile, useSize } from '@/hooks/use-viewport';
import { useGuideOwner } from '@/components/guide/owners';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { Tooltip } from '@/components/ui/tooltip';
import { ActiveInstrumentRow, EmptyInstrumentCard, InstrumentPlayButton } from './shared';
import { LayerPreviewButton } from './preview';

export interface SamplerProps {
  active?: boolean;
  inline?: boolean;
  onImportComplete?: (trackId: string) => void;
}

function stripExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

export const Sampler: React.FC<SamplerProps> = ({ onImportComplete, active = true, inline = false }) => {
  const songId = useDawStore((s) => s.songId);
  const tracks = useDawStore((s) => s.tracks);
  const addTrack = useDawStore((s) => s.addTrack);
  const addClip = useDawStore((s) => s.addClip);
  const addTrackDevice = useDawStore((s) => s.addTrackDevice);
  const updateTrackDevice = useDawStore((s) => s.updateTrackDevice);
  const isPlaying = useDawStore((s) => s.isPlaying);

  const theme = useMemo(() => readTheme(), []);
  const isMobile = useMobile();

  const [isDragging, setIsDragging] = useState(false);
  const [audioBuffer, setAudioBuffer] = useState<AudioBuffer | null>(null);
  const [fileName, setFileName] = useState<string>('');
  const [fileUrl, setFileUrl] = useState<string>('');
  const [peaks, setPeaks] = useState<number[]>([]);
  const [numSlices, setNumSlices] = useState<number>(8);
  const [slicePage, setSlicePage] = useState<number>(0);
  const [activeSlice, setActiveSlice] = useState<number | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [importing, setImporting] = useState(false);
  const [choppingTrackId, setChoppingTrackId] = useState<string | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);

  // ADSR envelope state
  const [attack, setAttack] = useState<number>(0.005);
  const [decay, setDecay] = useState<number>(0.18);
  const [sustain, setSustain] = useState<number>(0.8);
  const [release, setRelease] = useState<number>(0.25);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const waveBoxRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const modalCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const ownsObjectUrlRef = useRef<boolean>(false);

  const waveSize = useSize(waveBoxRef);

  const choppableTracks = useMemo(
    () => tracks.filter((t) => t.clips.some((c) => Boolean(c.url))).slice(0, 6),
    [tracks],
  );

  const slicesPerPage = isMobile ? 4 : 8;
  const slicePageCount = Math.max(1, Math.ceil(numSlices / slicesPerPage));
  const safeSlicePage = Math.max(0, Math.min(slicePage, slicePageCount - 1));
  const visibleSlices = useMemo(() => {
    const start = safeSlicePage * slicesPerPage;
    const end = Math.min(numSlices, start + slicesPerPage);
    return Array.from({ length: Math.max(0, end - start) }, (_, i) => start + i);
  }, [safeSlicePage, slicesPerPage, numSlices]);

  useEffect(
    () => () => {
      if (fileUrl && ownsObjectUrlRef.current) URL.revokeObjectURL(fileUrl);
    },
    [fileUrl],
  );

  useEffect(() => {
    if (!audioBuffer) return;
    const targets = [canvasRef.current, isModalOpen ? modalCanvasRef.current : null].filter(
      (c): c is HTMLCanvasElement => Boolean(c),
    );
    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;

    for (const canvas of targets) {
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;

      const width = Math.max(160, canvas.clientWidth || waveSize.width || 320);
      const height = Math.max(32, canvas.clientHeight || waveSize.height || 56);

      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      if (activeSlice !== null && numSlices > 1) {
        const sliceW = width / numSlices;
        ctx.save();
        ctx.globalAlpha = 0.16;
        ctx.fillStyle = theme.accent;
        ctx.fillRect(activeSlice * sliceW, 0, sliceW, height);
        ctx.restore();
      }

      if (peaks.length > 0) {
        const barSpan = width / peaks.length;
        const barW = Math.max(1, barSpan - 1);
        const midY = height / 2;
        const maxH = height * 0.84;

        for (let i = 0; i < peaks.length; i++) {
          const amp = Math.max(0.08, Math.min(1, peaks[i] ?? 0));
          const h = amp * maxH;
          const x = i * barSpan;
          const sliceOfBar = Math.floor((i / peaks.length) * numSlices);
          const inActiveSlice = activeSlice !== null && sliceOfBar === activeSlice;
          ctx.fillStyle = inActiveSlice ? theme.accent : theme.primary;
          ctx.globalAlpha = inActiveSlice ? 0.96 : 0.72;
          ctx.fillRect(x, midY - h / 2, barW, h);
        }
        ctx.globalAlpha = 1;
      }

      if (numSlices > 1) {
        ctx.strokeStyle = theme.warning;
        ctx.globalAlpha = 0.65;
        ctx.lineWidth = 1;
        for (let i = 1; i < numSlices; i++) {
          const x = Math.round((i / numSlices) * width) + 0.5;
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, height);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
    }
  }, [audioBuffer, peaks, numSlices, activeSlice, waveSize.width, waveSize.height, theme, isModalOpen]);

  const guideBufferRef = useRef(audioBuffer);
  guideBufferRef.current = audioBuffer;
  useGuideOwner({
    id: 'sample',
    scope: songId ?? 'loading',
    handles: (step) => active && step.owner === 'sample',
    prepare: ({ step }) =>
      !audioBuffer && step.id !== 'Q1'
        ? {
            retry: () => Boolean(guideBufferRef.current),
            target: 'sample.source',
            description: 'Add audio before choosing a slice or importing it.',
          }
        : {},
  });

  const handleFileProcess = async (file: File | Blob, customName?: string) => {
    dawEngine.stopAuditionTake();
    setPreviewing(false);
    setActiveSlice(null);
    setAudioBuffer(null);
    setPeaks([]);
    const name = customName || (file instanceof File ? file.name : `sample-${Date.now()}.wav`);
    setFileName(name);
    const objectUrl = URL.createObjectURL(file);
    ownsObjectUrlRef.current = true;
    setFileUrl(objectUrl);

    try {
      const decoded = await decodeAudioFile(file);
      const generatedPeaks = extractPeaksFromBuffer(decoded, 128);
      setAudioBuffer(decoded);
      setPeaks(generatedPeaks);
      setIsModalOpen(true);
    } catch (err) {
      console.error('Audio decode error:', err);
      toast.error('Failed to decode audio data');
    }
  };

  const handleChopTrack = async (srcTrack: DAWTrack) => {
    const clip = srcTrack.clips.find((c) => Boolean(c.url));
    if (!clip || choppingTrackId) return;
    setChoppingTrackId(srcTrack.id);
    try {
      dawEngine.stopAuditionTake();
      setPreviewing(false);
      setActiveSlice(null);

      let decoded = dawEngine.getClipAudioBuffer(srcTrack.id, clip.id);
      if (!decoded) {
        const res = await fetch(clip.url);
        if (!res.ok) throw new Error(`Could not load ${srcTrack.name} audio`);
        const blob = await res.blob();
        decoded = await decodeAudioFile(blob);
      }

      ownsObjectUrlRef.current = false;
      setFileUrl(clip.url);
      setFileName(`${srcTrack.name} stem`);
      setAudioBuffer(decoded);
      setPeaks(extractPeaksFromBuffer(decoded, 128));
      toast.success(`Loaded ${srcTrack.name} into slicer (${numSlices} slices)`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Could not chop ${srcTrack.name}`);
    } finally {
      setChoppingTrackId(null);
    }
  };

  const handleToggleVoiceRecord = async () => {
    if (isRecording) {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      setIsRecording(false);
    } else {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        audioChunksRef.current = [];
        const mediaRecorder = new MediaRecorder(stream);
        mediaRecorderRef.current = mediaRecorder;

        mediaRecorder.ondataavailable = (e) => {
          if (e.data.size > 0) audioChunksRef.current.push(e.data);
        };

        mediaRecorder.onstop = () => {
          const audioBlob = new Blob(audioChunksRef.current, { type: mediaRecorder.mimeType });
          stream.getTracks().forEach((t) => t.stop());
          void handleFileProcess(audioBlob, `Voice Sample ${new Date().toLocaleTimeString()}`);
          toast.success('Voice sample captured!');
        };

        mediaRecorder.start();
        setIsRecording(true);
        toast.info('Recording voice sample... Click stop when finished.');
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : 'Microphone access denied or unavailable');
      }
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      void handleFileProcess(e.dataTransfer.files[0]);
    }
  };

  useEffect(() => {
    if (!isPlaying && previewing) {
      setPreviewing(false);
    }
  }, [isPlaying, previewing]);

  const handlePreviewSample = (sliceIdx?: number) => {
    if (!fileUrl || !audioBuffer) {
      if (isPlaying) {
        dawEngine.pauseTransport();
        return;
      }
      void dawEngine.init().catch(() => {});
      void dawEngine.startTransport(false);
      return;
    }
    if (sliceIdx === undefined && previewing) {
      dawEngine.stopAuditionTake();
      setPreviewing(false);
      return;
    }
    void dawEngine.init().catch(() => {});
    setActiveSlice(sliceIdx ?? null);
    const start = sliceIdx === undefined ? 0 : (sliceIdx * audioBuffer.duration) / numSlices;
    const end =
      sliceIdx === undefined ? audioBuffer.duration : start + audioBuffer.duration / numSlices;
    dawEngine.auditionTake(fileUrl, start, end, 0);
    setPreviewing(true);
  };

  const handleImportToDaw = async () => {
    if (!audioBuffer || !fileUrl || importing) return;
    setImporting(true);
    try {
      const channels = Array.from({ length: audioBuffer.numberOfChannels }, (_, index) =>
        audioBuffer.getChannelData(index),
      );
      const wav = dawEngine.encodeWavBlob(channels, audioBuffer.sampleRate, audioBuffer.length);
      const response = await uploadWav(songId, wav, 'sample.wav');
      const result = (await response.json()) as { url?: string; error?: string };
      if (!response.ok || !result.url) throw new Error(result.error || 'Could not save sample');

      const sliced = numSlices > 1 && activeSlice !== null;
      const offset = sliced ? (activeSlice * audioBuffer.duration) / numSlices : 0;
      const duration = sliced ? audioBuffer.duration / numSlices : audioBuffer.duration;
      const trackName = `SAMPLE: ${stripExtension(fileName)}`;
      const newTrack = addTrack('sample', trackName);
      const clip: DAWClip = {
        id: `clip-${crypto.randomUUID()}`,
        name: sliced ? `${fileName} (Slice ${activeSlice + 1})` : fileName,
        url: result.url,
        startTime: 0,
        duration,
        offset,
        peaks: sliced
          ? peaks.slice(
              Math.floor((offset / audioBuffer.duration) * peaks.length),
              Math.floor(((offset + duration) / audioBuffer.duration) * peaks.length),
            )
          : peaks,
      };
      addClip(newTrack.id, clip);
      const dev = addTrackDevice(newTrack.id, 'sampler');
      updateTrackDevice(newTrack.id, dev.id, {
        params: { attack, decay, sustain, release },
      });
      await dawEngine.loadClip(newTrack.id, clip.id, result.url, 0, offset, duration);
      dawEngine.stopAuditionTake();
      setPreviewing(false);
      toast.success(`Imported sample into track "${trackName}"`);
      onImportComplete?.(newTrack.id);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not import sample');
    } finally {
      setImporting(false);
    }
  };

  const isPreviewActive = audioBuffer ? previewing : isPlaying;

  const renderSamplerContent = (inModal = false) => (
    <>
      <div className="sample-toolbar-row">
        <div className="wb-sampler-left-meta">
          {!inModal && (
            <LayerPreviewButton
              isPlaying={isPreviewActive}
              onToggle={() => handlePreviewSample()}
              compact={isMobile}
              tooltip="Preview layer"
            />
          )}
          {audioBuffer ? (
            <span className="sample-file-name">
              {fileName} ({audioBuffer.duration.toFixed(1)}s)
            </span>
          ) : choppableTracks.length > 0 ? (
            <div className="wb-chop-row">
              <span className="wb-chop-lbl">
                <Scissors size={11} /> CHOP:
              </span>
              {choppableTracks.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className="wb-preset-pill"
                  style={{ '--ch-color': t.id === 'master' ? '#4ef5b8' : getStemColor(t.name) } as React.CSSProperties}
                  disabled={choppingTrackId !== null}
                  onClick={() => void handleChopTrack(t)}
                >
                  {choppingTrackId === t.id ? '...' : formatTrackBadgeCode(t)}
                </button>
              ))}
            </div>
          ) : (
            <span className="wb-muted-tag">SAMPLER &amp; SLICER</span>
          )}
        </div>

        <div className="sample-header-actions">
          {audioBuffer && (
            <>
              <Select
                value={String(numSlices)}
                onValueChange={(v) => {
                  setNumSlices(parseInt(v, 10));
                  setActiveSlice(null);
                  setSlicePage(0);
                }}
              >
                <SelectTrigger
                  className="toolbox-text-input toolbox-select-compact select-field-trigger"
                  aria-label="Slice count"
                  data-guide="sample.slices"
                >
                  <span>{numSlices} SLICES</span>
                  <ChevronDown size={11} aria-hidden="true" />
                </SelectTrigger>
                <SelectContent sheetTitle="SLICE COUNT">
                  {[2, 4, 8, 16].map((count) => (
                    <SelectItem key={count} value={String(count)}>
                      {count} SLICES
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <Tooltip title="Select a Different Audio File">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    dawEngine.stopAuditionTake();
                    setPreviewing(false);
                    setActiveSlice(null);
                    setAudioBuffer(null);
                    setPeaks([]);
                    setFileUrl('');
                  }}
                >
                  <RefreshCw size={12} />
                  <span className="daw-btn-label">REPLACE</span>
                </Button>
              </Tooltip>
            </>
          )}

          <Tooltip title={isRecording ? 'Stop Voice Recording' : 'Record Microphone Voice Sample'}>
            <Button
              size="sm"
              variant={isRecording ? 'danger' : 'ghost'}
              data-guide="sample.record"
              onClick={() => void handleToggleVoiceRecord()}
            >
              {isRecording ? <Square size={12} /> : <Mic size={12} color={theme.error} />}
              <span className="daw-btn-label">{isRecording ? 'STOP' : 'RECORD'}</span>
            </Button>
          </Tooltip>

          {audioBuffer && (
            <Tooltip title="Import Sample into DAW Workstation">
              <Button
                size="sm"
                variant="primary"
                data-guide="sample.import"
                onClick={() => void handleImportToDaw()}
                disabled={importing}
              >
                <Plus size={12} />
                <span className="daw-btn-label">IMPORT</span>
              </Button>
            </Tooltip>
          )}

          {inline && !inModal && (
            <button
              type="button"
              className="wb-btn-xs"
              aria-label="Expand Sampler"
              onClick={() => setIsModalOpen(true)}
            >
              <Maximize2 size={11} />
            </button>
          )}
        </div>
      </div>

      {!audioBuffer ? (
        <div
          onDrop={handleDrop}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onClick={() => fileInputRef.current?.click()}
          data-guide={!inModal ? 'sample.source' : undefined}
          role="button"
          tabIndex={0}
          aria-label="Upload sample"
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          className={`sample-dropzone ${isDragging ? 'active' : ''}`}
        >
          <Upload
            size={22}
            color={isDragging ? theme.accent : theme.textTertiary}
            className="sample-dropzone-icon"
          />
          <p className="sample-dropzone-title">
            Drop audio loop/sample, click to browse, or choose CHOP above
          </p>
          <p className="sample-dropzone-sub">
            WAV, MP3, FLAC, OGG · Live slice pads &amp; ADSR shaping
          </p>
        </div>
      ) : (
        <div className="sample-active-container">
          <div
            ref={!inModal ? waveBoxRef : undefined}
            className="sample-waveform-box"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const frac = Math.max(0, Math.min(0.999, (e.clientX - rect.left) / Math.max(1, rect.width)));
              handlePreviewSample(Math.floor(frac * numSlices));
            }}
          >
            <canvas
              ref={inModal ? modalCanvasRef : canvasRef}
              className="sample-waveform-inner"
              aria-label="Sample waveform"
            />
          </div>

          <div className="sample-slices-grid">
            {slicePageCount > 1 && (
              <button
                type="button"
                className="sample-slice-btn"
                disabled={safeSlicePage <= 0}
                onClick={() => setSlicePage((p) => Math.max(0, p - 1))}
                aria-label="Previous slices"
              >
                <ChevronLeft size={12} />
              </button>
            )}
            {visibleSlices.map((idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => handlePreviewSample(idx)}
                className={`sample-slice-btn ${activeSlice === idx ? 'active' : ''}`}
              >
                Slice {idx + 1}
              </button>
            ))}
            {slicePageCount > 1 && (
              <button
                type="button"
                className="sample-slice-btn"
                disabled={safeSlicePage >= slicePageCount - 1}
                onClick={() => setSlicePage((p) => Math.min(slicePageCount - 1, p + 1))}
                aria-label="Next slices"
              >
                <ChevronRight size={12} />
              </button>
            )}
          </div>

          {/* ADSR Envelope Row */}
          {(!isMobile || inModal) && (
            <div className="wb-sampler-adsr">
              <label className="wb-adsr-cell">
                <span>ATK {Math.round(attack * 1000)}ms</span>
                <input type="range" min={0.001} max={0.5} step={0.005} value={attack} onChange={(e) => setAttack(parseFloat(e.target.value))} />
              </label>
              <label className="wb-adsr-cell">
                <span>DEC {Math.round(decay * 1000)}ms</span>
                <input type="range" min={0.01} max={1.5} step={0.02} value={decay} onChange={(e) => setDecay(parseFloat(e.target.value))} />
              </label>
              <label className="wb-adsr-cell">
                <span>SUS {Math.round(sustain * 100)}%</span>
                <input type="range" min={0} max={1} step={0.02} value={sustain} onChange={(e) => setSustain(parseFloat(e.target.value))} />
              </label>
              <label className="wb-adsr-cell">
                <span>REL {Math.round(release * 1000)}ms</span>
                <input type="range" min={0.01} max={2.0} step={0.02} value={release} onChange={(e) => setRelease(parseFloat(e.target.value))} />
              </label>
            </div>
          )}
        </div>
      )}
    </>
  );

  return (
    <div className="sample-importer-wrap wb-inst-item">
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*"
        className="sample-file-input"
        onChange={(e) => {
          if (e.target.files && e.target.files[0]) {
            void handleFileProcess(e.target.files[0]);
          }
        }}
      />
      {!audioBuffer ? (
        <EmptyInstrumentCard
          classPrefix="sampler"
          icon={<Scissors size={16} />}
          title="Sampler"
          description="Drop audio, record voice, or chop stems into live ADSR slices."
          fullLabel="OPEN SAMPLER"
          shortLabel="OPEN"
          guideId="sample.source"
          onCreate={() => setIsModalOpen(true)}
        />
      ) : (
        <ActiveInstrumentRow
          classPrefix="sampler"
          icon={<Scissors size={16} />}
          title="Sampler"
          summary={`${fileName} · ${audioBuffer.duration.toFixed(1)}s · ${numSlices} slices`}
          ctaFull="OPEN SAMPLER"
          ctaShort="OPEN"
          previewAction={
            <LayerPreviewButton
              isPlaying={isPreviewActive}
              onToggle={() => handlePreviewSample()}
              compact
              tooltip="Preview sample"
            />
          }
          onOpen={() => setIsModalOpen(true)}
        />
      )}

      {isModalOpen && (
        <Modal
          isOpen={isModalOpen}
          onClose={() => setIsModalOpen(false)}
          title={`SAMPLER & SLICER${fileName ? ` • ${fileName.toUpperCase()}` : ''}`}
          headerMeta={
            <InstrumentPlayButton
              isPlaying={isPreviewActive}
              onToggle={() => handlePreviewSample()}
              shortcut="Space"
            />
          }
          size="lg"
        >
          <div className="daw-instrument-modal-body">{renderSamplerContent(true)}</div>
        </Modal>
      )}
    </div>
  );
};
