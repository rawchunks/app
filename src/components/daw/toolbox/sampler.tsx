import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Mic,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Square,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { useDawStore } from '@/lib/daw/store';
import type { DAWClip } from '@/lib/daw/types';
import { dawEngine } from '@/lib/daw/engine';
import { decodeAudioFile, extractPeaksFromBuffer } from '@/lib/audio/peaks';
import { uploadWav } from '@/lib/api/editing';
import { readTheme } from '@/lib/theme';
import { useMobile, useSize } from '@/hooks/use-viewport';
import { useGuideOwner } from '@/components/guide/owners';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { Tooltip } from '@/components/ui/tooltip';

export interface SamplerProps {
  active?: boolean;
  onImportComplete?: (trackId: string) => void;
}

function stripExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

export const Sampler: React.FC<SamplerProps> = ({ onImportComplete, active = true }) => {
  const songId = useDawStore((s) => s.songId);
  const addTrack = useDawStore((s) => s.addTrack);
  const addClip = useDawStore((s) => s.addClip);
  const isPlaying = useDawStore((s) => s.isPlaying);

  const theme = useMemo(() => readTheme(), []);
  const isMobile = useMobile();

  const [isDragging, setIsDragging] = useState(false);
  const [audioBuffer, setAudioBuffer] = useState<AudioBuffer | null>(null);
  const [fileName, setFileName] = useState<string>('');
  const [fileUrl, setFileUrl] = useState<string>('');
  const [peaks, setPeaks] = useState<number[]>([]);
  const [numSlices, setNumSlices] = useState<number>(4);
  const [slicePage, setSlicePage] = useState<number>(0);
  const [activeSlice, setActiveSlice] = useState<number | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [importing, setImporting] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const waveBoxRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const waveSize = useSize(waveBoxRef);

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
      if (fileUrl) URL.revokeObjectURL(fileUrl);
    },
    [fileUrl],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !audioBuffer) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const width = Math.max(160, waveSize.width || 320);
    const height = Math.max(32, waveSize.height || 48);
    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;

    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    if (activeSlice !== null && numSlices > 1) {
      const sliceW = width / numSlices;
      ctx.save();
      ctx.globalAlpha = 0.14;
      ctx.fillStyle = theme.accent;
      ctx.fillRect(activeSlice * sliceW, 0, sliceW, height);
      ctx.restore();
    }

    if (peaks.length > 0) {
      const barSpan = width / peaks.length;
      const barW = Math.max(1, barSpan - 1);
      const midY = height / 2;
      const maxH = height * 0.82;

      for (let i = 0; i < peaks.length; i++) {
        const amp = Math.max(0.08, Math.min(1, peaks[i] ?? 0));
        const h = amp * maxH;
        const x = i * barSpan;
        const sliceOfBar = Math.floor((i / peaks.length) * numSlices);
        const inActiveSlice = activeSlice !== null && sliceOfBar === activeSlice;
        ctx.fillStyle = inActiveSlice ? theme.accent : theme.primary;
        ctx.globalAlpha = inActiveSlice ? 0.95 : 0.72;
        ctx.fillRect(x, midY - h / 2, barW, h);
      }
      ctx.globalAlpha = 1;
    }

    if (numSlices > 1) {
      ctx.strokeStyle = theme.warning;
      ctx.globalAlpha = 0.6;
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
  }, [audioBuffer, peaks, numSlices, activeSlice, waveSize.width, waveSize.height, theme]);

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
    setFileUrl(objectUrl);

    try {
      const decoded = await decodeAudioFile(file);
      const generatedPeaks = extractPeaksFromBuffer(decoded, 120);
      setAudioBuffer(decoded);
      setPeaks(generatedPeaks);
    } catch (err) {
      console.error('Audio decode error:', err);
      toast.error('Failed to decode audio data');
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
          if (e.data.size > 0) {
            audioChunksRef.current.push(e.data);
          }
        };

        mediaRecorder.onstop = () => {
          const audioBlob = new Blob(audioChunksRef.current, { type: mediaRecorder.mimeType });
          stream.getTracks().forEach((t) => t.stop());
          void handleFileProcess(audioBlob, `Voice Sample ${new Date().toLocaleTimeString()}`);
          toast.success('Voice sample captured successfully!');
        };

        mediaRecorder.start();
        setIsRecording(true);
        toast.info('Recording voice sample... Click stop when finished.');
      } catch (err: unknown) {
        console.error('Microphone error:', err);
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

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = () => {
    setIsDragging(false);
  };

  const handlePreviewSample = (sliceIdx?: number) => {
    if (!fileUrl || !audioBuffer) return;
    if (sliceIdx === undefined && previewing && isPlaying) {
      dawEngine.stopAuditionTake();
      setPreviewing(false);
      return;
    }
    setActiveSlice(sliceIdx ?? null);
    const start = sliceIdx === undefined ? 0 : (sliceIdx * audioBuffer.duration) / numSlices;
    const end =
      sliceIdx === undefined
        ? audioBuffer.duration
        : start + audioBuffer.duration / numSlices;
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

  return (
    <div className="sample-importer-wrap">
      <div className="sample-toolbar-row">
        {audioBuffer && (
          <div className="sample-file-meta">
            <span className="sample-file-name">
              {fileName} ({audioBuffer.duration.toFixed(1)}s)
            </span>
          </div>
        )}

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

              <Tooltip title={previewing && isPlaying ? 'Stop Preview' : 'Preview Sample'}>
                <Button size="sm" variant="ghost" onClick={() => handlePreviewSample()}>
                  {previewing && isPlaying ? <Pause size={12} /> : <Play size={12} />}
                  <span className="daw-btn-label">PREVIEW</span>
                </Button>
              </Tooltip>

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
        </div>
      </div>

      {!audioBuffer ? (
        <div
          onDrop={handleDrop}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onClick={() => fileInputRef.current?.click()}
          data-guide="sample.source"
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
            size={28}
            color={isDragging ? theme.accent : theme.textTertiary}
            className="sample-dropzone-icon"
          />
          <p className="sample-dropzone-title">
            Drag &amp; drop audio loops or samples here, or click to browse
          </p>
          <p className="sample-dropzone-sub">
            Supports WAV, MP3, FLAC, OGG • Or record microphone voice samples directly
          </p>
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
        </div>
      ) : (
        <div className="sample-active-container">
          <div ref={waveBoxRef} className="sample-waveform-box">
            <canvas
              ref={canvasRef}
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
        </div>
      )}
    </div>
  );
};
