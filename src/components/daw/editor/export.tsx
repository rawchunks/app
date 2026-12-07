import React, { useMemo, useState } from 'react';
import { Download, FileAudio, FileCode2, FileMusic, Loader2, Package } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { parseWav } from '@/lib/audio/decode';
import { dawEngine } from '@/lib/daw/engine';
import {
  encodeFlacLossless,
  encodeMp3Real,
  exportDawProjectBlob,
  exportMidiBlob,
  exportMusicXmlBlob,
  exportWavBlob,
  type WavBitDepth,
} from '@/lib/daw/interchange';
import { formatTimecode } from '@/lib/daw/snap';
import { useDawStore } from '@/lib/daw/store';

export type ExportFormat = 'wav' | 'flac' | 'mp3' | 'dawproject' | 'midi' | 'musicxml';
export type ExportScope = 'mix' | 'selection' | 'track';
export type ExportNorm = 'none' | 'peak' | 'lufs14';

export interface Props {
  isOpen: boolean;
  onClose: () => void;
  songTitle: string;
}

const FORMAT_SPECS: ReadonlyArray<{
  id: ExportFormat;
  label: string;
  ext: string;
  sub: string;
  audio: boolean;
  icon: React.ComponentType<{ size?: number }>;
}> = [
  { id: 'wav', label: 'WAV', ext: 'wav', sub: 'Uncompressed PCM', audio: true, icon: FileAudio },
  { id: 'flac', label: 'FLAC', ext: 'flac', sub: 'Lossless archive', audio: true, icon: FileAudio },
  { id: 'mp3', label: 'MP3', ext: 'mp3', sub: 'Compact stereo', audio: true, icon: FileAudio },
  { id: 'dawproject', label: 'DAWproject', ext: 'dawproject', sub: 'Multi-DAW bundle', audio: false, icon: Package },
  { id: 'midi', label: 'MIDI', ext: 'mid', sub: 'SMF Type 1 notes', audio: false, icon: FileMusic },
  { id: 'musicxml', label: 'MusicXML', ext: 'musicxml', sub: 'Notation score', audio: false, icon: FileCode2 },
];

function sanitizeFilename(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || 'rawchunks-export';
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function computeNormGain(channels: Float32Array[], mode: ExportNorm): number {
  if (mode === 'none' || channels.length === 0) return 1.0;
  let peak = 0;
  let sumSq = 0;
  let count = 0;
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) {
      const s = ch[i];
      const abs = Math.abs(s);
      if (abs > peak) peak = abs;
      sumSq += s * s;
      count++;
    }
  }
  if (peak < 1e-6) return 1.0;
  const ceiling = Math.pow(10, -1 / 20); // -1 dBTP
  if (mode === 'peak') {
    return ceiling / peak;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, count));
  const currentDb = 20 * Math.log10(Math.max(1e-6, rms));
  const targetGain = Math.pow(10, (-14 - currentDb) / 20);
  return Math.min(targetGain, ceiling / peak);
}

export const Export: React.FC<Props> = ({ isOpen, onClose, songTitle }) => {
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const selection = useDawStore((s) => s.selection);
  const duration = useDawStore((s) => s.duration);
  const bpm = useDawStore((s) => s.bpm);
  const timeSignature = useDawStore((s) => s.timeSignature);
  const songScore = useDawStore((s) => s.songScore);

  const [format, setFormat] = useState<ExportFormat>('wav');
  const [wavDepth, setWavDepth] = useState<WavBitDepth>(24);
  const [flacDepth, setFlacDepth] = useState<16 | 24>(24);
  const [mp3Bitrate, setMp3Bitrate] = useState<192 | 256 | 320>(320);
  const [scope, setScope] = useState<ExportScope>('mix');
  const [norm, setNorm] = useState<ExportNorm>('none');
  const [exporting, setExporting] = useState(false);

  const hasSelection = Boolean(selection && selection.end > selection.start + 0.05);
  const selectedTrack = useMemo(
    () => tracks.find((t) => t.id === selectedTrackId),
    [tracks, selectedTrackId],
  );
  const activeSpec = FORMAT_SPECS.find((s) => s.id === format) ?? FORMAT_SPECS[0];

  const handleExport = async () => {
    setExporting(true);
    try {
      const baseName = sanitizeFilename(songTitle);

      if (format === 'dawproject') {
        const blob = exportDawProjectBlob({
          title: songTitle,
          bpm,
          timeSignature,
          duration,
          tracks,
        });
        downloadBlob(blob, `${baseName}.dawproject`);
        toast.success('Exported DAWproject archive');
        onClose();
        return;
      }

      if (format === 'midi') {
        const blob = exportMidiBlob(tracks, bpm, timeSignature);
        downloadBlob(blob, `${baseName}.mid`);
        toast.success('Exported Standard MIDI file');
        onClose();
        return;
      }

      if (format === 'musicxml') {
        const blob = exportMusicXmlBlob(tracks, bpm, timeSignature, songTitle, songScore);
        downloadBlob(blob, `${baseName}.musicxml`);
        toast.success('Exported MusicXML score');
        onClose();
        return;
      }

      const audibleIds =
        scope === 'track' && selectedTrack
          ? [selectedTrack.id]
          : tracks
              .filter((t) => !t.muted && t.mounted !== false && t.clips.length > 0)
              .map((t) => t.id);
      const targetIds = audibleIds.length > 0 ? audibleIds : ['master'];

      const startSec = scope === 'selection' && hasSelection && selection ? selection.start : 0;
      const endSec =
        scope === 'selection' && hasSelection && selection
          ? selection.end
          : Math.max(duration, 1);

      const renderedWav = await dawEngine.render(targetIds, endSec, true, startSec);
      const ab = await renderedWav.arrayBuffer();
      const parsed = parseWav(ab, { strict: false });
      if (!parsed || parsed.totalFrames <= 0) {
        throw new Error('Could not decode rendered audio');
      }

      const chCount = Math.min(2, Math.max(1, parsed.channels));
      const channels: Float32Array[] = [];
      for (let c = 0; c < chCount; c++) {
        const arr = new Float32Array(parsed.totalFrames);
        for (let i = 0; i < parsed.totalFrames; i++) {
          arr[i] = parsed.readSample(i, c);
        }
        channels.push(arr);
      }

      const gain = computeNormGain(channels, norm);
      if (Math.abs(gain - 1) > 1e-4) {
        for (const ch of channels) {
          for (let i = 0; i < ch.length; i++) {
            ch[i] = Math.max(-1, Math.min(1, ch[i] * gain));
          }
        }
      }

      let outBlob: Blob;
      let detailNote = '';
      if (format === 'wav') {
        outBlob = exportWavBlob(channels, parsed.sampleRate, wavDepth, { dither: wavDepth === 16 });
      } else if (format === 'flac') {
        const res = await encodeFlacLossless(channels, parsed.sampleRate, flacDepth);
        outBlob = res.blob;
        const savedPct = Math.max(0, Math.round((1 - res.compressionRatio) * 100));
        detailNote = savedPct > 0 ? ` (${savedPct}% compressed)` : '';
      } else {
        outBlob = await encodeMp3Real(channels, parsed.sampleRate, mp3Bitrate);
      }

      const suffix =
        scope === 'selection'
          ? '-region'
          : scope === 'track' && selectedTrack
            ? `-${sanitizeFilename(selectedTrack.name)}`
            : '';
      downloadBlob(outBlob, `${baseName}${suffix}.${activeSpec.ext}`);
      toast.success(`Exported ${activeSpec.label}${detailNote}`);
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setExporting(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="EXPORT" size="md" className="c1-export-modal">
      <div className="c1-modal-stack">
        <div className="c1-export-grid" role="radiogroup" aria-label="Export format">
          {FORMAT_SPECS.map((spec) => {
            const Icon = spec.icon;
            const active = format === spec.id;
            return (
              <button
                key={spec.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`c1-export-tile ${active ? 'active' : ''}`}
                onClick={() => setFormat(spec.id)}
              >
                <div className="c1-export-tile-top">
                  <Icon size={13} />
                  <span>{spec.label}</span>
                </div>
                <span className="c1-export-tile-sub">{spec.sub}</span>
              </button>
            );
          })}
        </div>

        {activeSpec.audio && (
          <div className="c1-export-options">
            {format === 'wav' && (
              <div className="c1-export-row">
                <span className="c1-export-lbl">BIT DEPTH</span>
                <div className="c1-export-pills">
                  {([16, 24, 32] as const).map((d) => (
                    <button
                      key={d}
                      type="button"
                      className={`c1-btn c1-btn-xs ${wavDepth === d ? 'c1-btn-green' : ''}`}
                      onClick={() => setWavDepth(d)}
                    >
                      {d === 32 ? '32-BIT FLOAT' : d === 16 ? '16-BIT TPDF' : '24-BIT PCM'}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {format === 'flac' && (
              <div className="c1-export-row">
                <span className="c1-export-lbl">BIT DEPTH</span>
                <div className="c1-export-pills">
                  {([16, 24] as const).map((d) => (
                    <button
                      key={d}
                      type="button"
                      className={`c1-btn c1-btn-xs ${flacDepth === d ? 'c1-btn-green' : ''}`}
                      onClick={() => setFlacDepth(d)}
                    >
                      {d}-BIT
                    </button>
                  ))}
                </div>
              </div>
            )}

            {format === 'mp3' && (
              <div className="c1-export-row">
                <span className="c1-export-lbl">BITRATE</span>
                <div className="c1-export-pills">
                  {([192, 256, 320] as const).map((br) => (
                    <button
                      key={br}
                      type="button"
                      className={`c1-btn c1-btn-xs ${mp3Bitrate === br ? 'c1-btn-green' : ''}`}
                      onClick={() => setMp3Bitrate(br)}
                    >
                      {br} KBPS
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="c1-export-row">
              <span className="c1-export-lbl">RANGE</span>
              <div className="c1-export-pills">
                <button
                  type="button"
                  className={`c1-btn c1-btn-xs ${scope === 'mix' ? 'c1-btn-cyan' : ''}`}
                  onClick={() => setScope('mix')}
                >
                  FULL MIX ({formatTimecode(duration, false)})
                </button>
                <button
                  type="button"
                  disabled={!hasSelection}
                  className={`c1-btn c1-btn-xs ${scope === 'selection' ? 'c1-btn-cyan' : ''}`}
                  onClick={() => setScope('selection')}
                >
                  {hasSelection && selection
                    ? `REGION ${formatTimecode(selection.start, false)}–${formatTimecode(selection.end, false)}`
                    : 'SELECTION'}
                </button>
                {selectedTrack && selectedTrack.id !== 'master' && (
                  <button
                    type="button"
                    className={`c1-btn c1-btn-xs ${scope === 'track' ? 'c1-btn-cyan' : ''}`}
                    onClick={() => setScope('track')}
                  >
                    {selectedTrack.name.toUpperCase()}
                  </button>
                )}
              </div>
            </div>

            <div className="c1-export-row">
              <span className="c1-export-lbl">LEVEL</span>
              <div className="c1-export-pills">
                {(
                  [
                    { id: 'none', label: 'AS MIXED' },
                    { id: 'lufs14', label: '-14 LUFS' },
                    { id: 'peak', label: '-1 dBTP' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`c1-btn c1-btn-xs ${norm === item.id ? 'c1-btn-green' : ''}`}
                    onClick={() => setNorm(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        <div className="modal-footer-row c1-export-footer">
          <Button size="sm" variant="ghost" onClick={onClose} disabled={exporting}>
            CANCEL
          </Button>
          <Button size="sm" variant="primary" onClick={() => void handleExport()} disabled={exporting}>
            {exporting ? <Loader2 size={13} className="song-spin" /> : <Download size={13} />}
            <span>{exporting ? 'RENDERING…' : `DOWNLOAD .${activeSpec.ext.toUpperCase()}`}</span>
          </Button>
        </div>
      </div>
    </Modal>
  );
};
