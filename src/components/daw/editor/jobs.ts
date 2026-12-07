import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { isolateStems, submitEdit, uploadWav } from '@/lib/api/editing';
import { watch } from '@/lib/api/stream';
import { openGate } from '@/lib/gate';
import { fetchEditorLyrics, syncEditorLyrics } from '@/lib/lyrics/api';
import { collapseWhitespace } from '@/lib/lyrics/blocks';
import { dawEngine } from '@/lib/daw/engine';
import { useDawStore, isMasterLocallyModified } from '@/lib/daw/store';
import {
  interval,
  isFullSongRemixTake,
  isLayerTake,
  layerTrackName,
  source,
  sourceInterval,
  taskLabel,
} from '@/lib/daw/takes';
import type { Take } from '@/lib/daw/types';
import type { Options } from '@/hooks/use-options';
import { useCheck } from '@/hooks/use-check';
import { useSession } from '@/hooks/use-session';
import type { Scope, Song, Task } from '@/lib/schema';

export interface LyricsOptions {
  song: Song;
  readAddress?: string | null;
  effectiveAddress?: string | null;
  scopeRef: MutableRefObject<number>;
}

export function useLyrics({ song, readAddress, effectiveAddress, scopeRef }: LyricsOptions) {
  const lyricsPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lyricsReqSeqRef = useRef(0);

  const stopLyricsPoll = useCallback(() => {
    if (lyricsPollTimerRef.current) {
      clearTimeout(lyricsPollTimerRef.current);
      lyricsPollTimerRef.current = null;
    }
  }, []);

  const resetLyrics = useCallback(() => {
    stopLyricsPoll();
    const store = useDawStore.getState();
    store.setLyrics('');
    store.setVocalLanguage('');
    store.setLyricsAlignment(null);
    store.setLyricsStatus({
      hasExistingLyrics: false,
      isTranscribingLyrics: false,
      isAligningLyrics: false,
    });
  }, [stopLyricsPoll]);

  const pollSongLyrics = useCallback(
    (targetSongId: string, attempt = 0) => {
      const addr = readAddress || song.creator || '';
      stopLyricsPoll();
      const scope = scopeRef.current;
      const seq = ++lyricsReqSeqRef.current;
      const vocalLanguage = useDawStore.getState().vocalLanguage;

      void (async () => {
        try {
          const data = await fetchEditorLyrics(targetSongId, {
            language: vocalLanguage || undefined,
            userAddress: addr || undefined,
          });
          if (
            seq !== lyricsReqSeqRef.current ||
            scope !== scopeRef.current ||
            useDawStore.getState().songId !== targetSongId
          ) {
            return;
          }
          const store = useDawStore.getState();
          if (
            data.alignment &&
            Array.isArray(data.alignment.lines) &&
            data.alignment.lines.some((l) => typeof l?.start === 'number')
          ) {
            store.setLyricsAlignment(data.alignment);
          }
          if (typeof data.lyrics === 'string' && data.lyrics.trim() && data.lyrics.trim() !== '[Instrumental]') {
            const prev = store.lyrics ?? '';
            if (!prev || collapseWhitespace(prev) === collapseWhitespace(data.lyrics)) {
              store.setLyrics(data.lyrics);
            }
            store.setLyricsStatus({ hasExistingLyrics: true });
          }
          if ((data.status === 'transcribing' || data.status === 'aligning') && attempt < 20) {
            store.setLyricsStatus({
              isTranscribingLyrics: data.status === 'transcribing',
              isAligningLyrics: data.status === 'aligning',
            });
            lyricsPollTimerRef.current = setTimeout(() => {
              pollSongLyrics(targetSongId, attempt + 1);
            }, 2500);
          } else {
            store.setLyricsStatus({
              isTranscribingLyrics: false,
              isAligningLyrics: false,
            });
          }
        } catch {
          if (seq === lyricsReqSeqRef.current) {
            useDawStore.getState().setLyricsStatus({
              isTranscribingLyrics: false,
              isAligningLyrics: false,
            });
          }
        }
      })();
    },
    [readAddress, song.creator, scopeRef, stopLyricsPoll],
  );

  const handleExtractLyrics = useCallback(async () => {
    const addr = effectiveAddress || readAddress;
    if (!addr) {
      toast.error('Connect your account to extract lyrics');
      return;
    }
    const store = useDawStore.getState();
    if (store.isTranscribingLyrics || store.isAligningLyrics) return;
    stopLyricsPoll();
    const seq = ++lyricsReqSeqRef.current;
    store.setLyricsStatus({ isTranscribingLyrics: true });
    const scope = scopeRef.current;

    try {
      const data = await syncEditorLyrics(song.id, {
        userAddress: addr,
        vocalLanguage: store.vocalLanguage || undefined,
        mode: 'extract',
      });
      if (seq !== lyricsReqSeqRef.current || scope !== scopeRef.current || useDawStore.getState().songId !== song.id) {
        return;
      }
      const nextStore = useDawStore.getState();
      if (data.alignment && Array.isArray(data.alignment.lines) && data.alignment.lines.length > 0) {
        nextStore.setLyricsAlignment(data.alignment);
      }
      if (typeof data.lyrics === 'string' && data.lyrics.trim()) {
        nextStore.setLyrics(data.lyrics);
        nextStore.setLyricsStatus({ hasExistingLyrics: data.lyrics.trim() !== '[Instrumental]' });
        toast.success('Lyrics extracted & synced to timeline');
      } else {
        toast.info('No vocals detected in this track');
      }
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Could not extract lyrics');
    } finally {
      if (seq === lyricsReqSeqRef.current && scope === scopeRef.current) {
        useDawStore.getState().setLyricsStatus({ isTranscribingLyrics: false });
      }
    }
  }, [effectiveAddress, readAddress, song.id, scopeRef, stopLyricsPoll]);

  const handleAlignLyrics = useCallback(
    async (customLyrics?: string) => {
      const addr = effectiveAddress || readAddress;
      if (!addr) {
        toast.error('Connect your account to sync lyrics');
        return;
      }
      const store = useDawStore.getState();
      const textToAlign = (customLyrics ?? store.lyrics ?? '').trim();
      if (!textToAlign || textToAlign === '[Instrumental]') {
        toast.info('Add or extract lyrics first before syncing to timeline');
        return;
      }
      if (store.isAligningLyrics || store.isTranscribingLyrics) return;
      stopLyricsPoll();
      const seq = ++lyricsReqSeqRef.current;
      store.setLyricsStatus({ isAligningLyrics: true });
      const scope = scopeRef.current;

      try {
        const data = await syncEditorLyrics(song.id, {
          userAddress: addr,
          vocalLanguage: store.vocalLanguage || undefined,
          lyrics: textToAlign,
          mode: 'align',
        });
        if (
          seq !== lyricsReqSeqRef.current ||
          scope !== scopeRef.current ||
          useDawStore.getState().songId !== song.id
        ) {
          return;
        }
        const nextStore = useDawStore.getState();
        if (data.alignment && Array.isArray(data.alignment.lines) && data.alignment.lines.length > 0) {
          nextStore.setLyricsAlignment(data.alignment);
          nextStore.setLyrics(textToAlign);
          toast.success('Lyrics synced with timeline');
        } else {
          toast.info('Could not align lyrics to audio');
        }
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : 'Could not sync lyrics to timeline');
      } finally {
        if (seq === lyricsReqSeqRef.current && scope === scopeRef.current) {
          useDawStore.getState().setLyricsStatus({ isAligningLyrics: false });
        }
      }
    },
    [effectiveAddress, readAddress, song.id, scopeRef, stopLyricsPoll],
  );

  return {
    pollSongLyrics,
    handleExtractLyrics,
    handleAlignLyrics,
    resetLyrics,
    stopLyricsPoll,
  };
}

export interface JobsOptions {
  song: Song;
  readAddress?: string | null;
  addressRef: MutableRefObject<string | null | undefined>;
  scopeRef: MutableRefObject<number>;
  pollTimersRef: MutableRefObject<Map<string, ReturnType<typeof setTimeout>>>;
  editing?: Options['editing'];
  task: Task;
  selectedQuality: string;
  prompt: string;
  parameters: Record<string, string | number | string[]>;
  stemType: string;
  remixStrength: number;
  remixMode: 'style' | 'preserve';
  editMode: 'conservative' | 'balanced' | 'aggressive';
  editStrength: number;
  instrument: string;
  targetDuration: number;
  selectedTrackId: string;
  loadSongData: (opts?: { hydrateWip?: boolean }) => Promise<void>;
  onClearTaskPrompt: (submittedTask: Task) => void;
}

export function useJobs({
  song,
  readAddress,
  addressRef,
  scopeRef,
  pollTimersRef,
  editing,
  task,
  selectedQuality,
  prompt,
  parameters,
  stemType,
  remixStrength,
  remixMode,
  editMode,
  editStrength,
  instrument,
  targetDuration,
  selectedTrackId,
  loadSongData,
  onClearTaskPrompt,
}: JobsOptions) {
  const { refreshSession, refreshCredits } = useSession();
  const operations = useDawStore((s) => s.operations);
  const activeOps = operations.filter(
    (op) => op.status === 'submitting' || op.status === 'pending' || op.status === 'processing',
  );
  const activeOpCount = activeOps.length;
  const isSeparating = activeOps.some((op) => Boolean(op.isolate));

  const [progress, setProgress] = useState<number | undefined>(undefined);
  const streamControllersRef = useRef<Map<string, AbortController>>(new Map());

  const abortAllStreams = useCallback(() => {
    for (const timer of pollTimersRef.current.values()) clearTimeout(timer);
    pollTimersRef.current.clear();
    for (const ctrl of streamControllersRef.current.values()) ctrl.abort();
    streamControllersRef.current.clear();
  }, [pollTimersRef]);

  const showResult = useCallback(
    async (data: { take?: Take; stems?: any[] }) => {
      const store = useDawStore.getState();
      if (data.take) {
        const outDur = Number(data.take.provenance?.outputDuration);
        if (Number.isFinite(outDur) && outDur > store.duration) {
          store.setDuration(outDur);
        }
        store.upsertTake(data.take);
      }
      if (Array.isArray(data.stems) && data.stems.length > 0) {
        useDawStore.getState().syncStems(data.stems);
      }
      if (data.take) {
        if (isFullSongRemixTake(data.take)) {
          useDawStore.getState().setSelectedTrackId('master');
          toast.success('Remix ready');
        } else if (isLayerTake(data.take)) {
          const layerStemType = layerTrackName(data.take);
          const laneTrack = useDawStore.getState().tracks.find((t) => t.stemType === layerStemType);
          useDawStore.getState().setSelectedTrackId(laneTrack?.id ?? 'master');
          useDawStore.getState().setSelection(interval(data.take, useDawStore.getState().duration));
          toast.success('Layer ready');
        } else {
          const currentState = useDawStore.getState();
          const isAlreadyMounted = currentState.tracks.some(
            (t) => t.id === data.take!.id && t.activeTakeId === data.take!.id,
          );
          if (!isAlreadyMounted) {
            await currentState.toggleTake(data.take.id);
          }
          useDawStore.getState().setSelectedTrackId(data.take.id);
          useDawStore.getState().setSelection(interval(data.take, useDawStore.getState().duration));
          toast.success('Section ready');
        }
      } else {
        toast.success('Tracks ready');
      }
      void loadSongData({ hydrateWip: false });
    },
    [loadSongData],
  );

  const pollTask = useCallback(
    (job: { taskId: string; task: Task; stemId?: string }, address: string) => {
      const scope = scopeRef.current;
      const prevTimer = pollTimersRef.current.get(job.taskId);
      if (prevTimer) clearTimeout(prevTimer);
      pollTimersRef.current.delete(job.taskId);
      const prevCtrl = streamControllersRef.current.get(job.taskId);
      if (prevCtrl) prevCtrl.abort();

      const controller = new AbortController();
      streamControllersRef.current.set(job.taskId, controller);

      const query = new URLSearchParams({ songId: song.id, task: job.task, userAddress: address });
      if (job.stemId) query.set('stemId', job.stemId);

      void (async () => {
        let settled = false;
        try {
          await watch(
            `/api/editing/events/${encodeURIComponent(job.taskId)}?${query}`,
            controller.signal,
            async (data) => {
              if (scope !== scopeRef.current) return true;
              if (!data || !data.status) return false;
              if (data.status === 'error') {
                throw new Error(data.error || 'Audio processing failed');
              }
              if (typeof data.progress === 'number') {
                setProgress(data.progress);
              }
              useDawStore.setState((state) => ({
                operations: state.operations.map((item) =>
                  item.id === job.taskId
                    ? { ...item, status: data.status, progress: data.progress ?? item.progress }
                    : item,
                ),
              }));
              if (data.status === 'ready') {
                settled = true;
                streamControllersRef.current.delete(job.taskId);
                setProgress(100);
                await showResult(data);
                useDawStore.setState((state) => ({
                  operations: state.operations.filter((item) => item.id !== job.taskId),
                }));
                return true;
              }
              return false;
            },
            { userAddress: address },
          );
        } catch (error) {
          if (scope !== scopeRef.current || controller.signal.aborted) return;
          settled = true;
          streamControllersRef.current.delete(job.taskId);
          const message = error instanceof Error ? error.message : 'Failed to check audio status';
          useDawStore.setState((state) => ({
            operations: state.operations.filter((item) => item.id !== job.taskId),
          }));
          toast.error(message);
        } finally {
          if (streamControllersRef.current.get(job.taskId) === controller) {
            streamControllersRef.current.delete(job.taskId);
          }
          if (settled) {
            void refreshSession().catch(() => {});
            void refreshCredits().catch(() => {});
          }
        }
      })();
    },
    [song.id, scopeRef, pollTimersRef, showResult, refreshSession, refreshCredits],
  );

  // Resume pending operations when song/address loads (never abort active streams on re-renders)
  const pollTaskRef = useRef(pollTask);
  pollTaskRef.current = pollTask;
  useEffect(() => {
    if (!readAddress) return;
    const pendingOps = useDawStore
      .getState()
      .operations.filter((operation) => ['pending', 'processing'].includes(operation.status));
    for (const pending of pendingOps) {
      pollTaskRef.current({ taskId: pending.id, task: pending.task as Task, stemId: pending.stemId }, readAddress);
    }
  }, [song.id, readAddress]);

  const handleIsolateStems = useCallback(async () => {
    if (isSeparating) return;
    if (!addressRef.current) {
      if (!(await openGate({ steps: ['login'] }))) return;
    }
    const activeAddress = addressRef.current;
    if (!activeAddress) return;
    setProgress(undefined);
    const operation = crypto.randomUUID();
    const scope = scopeRef.current;
    useDawStore.setState((state) => ({
      operations: [...state.operations, { id: operation, task: 'extract', status: 'submitting', isolate: true }],
    }));

    try {
      const res = await isolateStems(song.id, activeAddress, 'all');
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to separate stems');
      }
      const data = await res.json();
      if (scope !== scopeRef.current) return;

      useDawStore.setState((state) => ({
        operations: state.operations.map((item) =>
          item.id === operation ? { ...item, id: data.taskId ?? operation, status: data.status } : item,
        ),
      }));
      if (data.status === 'ready') {
        setProgress(100);
        if (Array.isArray(data.stems) && data.stems.length > 0) {
          useDawStore.getState().syncStems(data.stems);
        }
        void loadSongData();
        useDawStore.setState((state) => ({
          operations: state.operations.filter((item) => item.id !== (data.taskId ?? operation)),
        }));
        toast.success('Tracks separated');
        return;
      }
      toast.success('Separating tracks...');
      if (data.taskId) {
        pollTask({ taskId: data.taskId, task: data.task, stemId: data.stemId }, activeAddress);
      }
    } catch (err: unknown) {
      if (scope !== scopeRef.current) return;
      useDawStore.setState((state) => ({
        operations: state.operations.filter((item) => item.id !== operation),
      }));
      toast.error(err instanceof Error ? err.message : 'Stem isolation failed');
    }
  }, [isSeparating, addressRef, scopeRef, song.id, loadSongData, pollTask]);

  const handleApplyEdit = useCallback(
    async (retry = false): Promise<void> => {
      const wasLoggedIn = Boolean(addressRef.current);
      if (!(await openGate({ steps: wasLoggedIn ? ['terms', 'funding'] : ['login', 'terms', 'funding'] }))) {
        return;
      }
      const activeAddress = addressRef.current;
      if (!activeAddress) return;

      setProgress(undefined);
      const submittedTask = task;
      const operation = crypto.randomUUID();
      const scope = scopeRef.current;
      useDawStore.setState((state) => ({
        operations: [...state.operations, { id: operation, task, status: 'submitting' }],
      }));

      try {
        const taskConfig = editing?.tasks.find((item) => item.id === task);
        const resolvedQuality = taskConfig?.modes.length
          ? taskConfig.modes.includes(selectedQuality)
            ? selectedQuality
            : taskConfig.modes[0]
          : selectedQuality || undefined;

        if (!editing || (task !== 'extract' && !resolvedQuality)) {
          throw new Error('Music options are unavailable');
        }

        const st = useDawStore.getState();
        const { tracks, takes, duration, bpm, bpmSource, selection, legoContextTrackIds } = st;
        const lyrics = st.lyrics ?? '';
        const vocalLanguage = st.vocalLanguage;

        const baseTake = takes.find((t) => t.task === 'text2music') ?? takes.find((t) => t.is_active);
        const seenContext = new Set<string>();
        const globalCaption = [
          ...(Array.isArray(song.genres) ? song.genres : []),
          ...(Array.isArray(song.production) ? song.production : []),
          ...(Array.isArray(song.mood) ? song.mood : []),
          ...(Array.isArray(song.vocal) ? song.vocal : []),
          ...(Array.isArray(song.tags) ? song.tags : []),
          baseTake?.prompt || '',
        ]
          .map((s) => String(s ?? '').trim())
          .filter((s) => {
            const key = s.toLowerCase();
            if (!key || seenContext.has(key)) return false;
            seenContext.add(key);
            return true;
          })
          .join(', ');

        const activeBpm =
          bpmSource !== 'unknown' && bpm > 0
            ? bpm
            : typeof parameters.bpm === 'number'
              ? parameters.bpm
              : undefined;
        const activeKeyScale =
          typeof parameters.keyScale === 'string' && parameters.keyScale.trim()
            ? parameters.keyScale.trim()
            : undefined;
        const activeTimeSignature =
          typeof parameters.timeSignature === 'string' && parameters.timeSignature.trim()
            ? parameters.timeSignature.trim()
            : undefined;
        const baseVoice = (baseTake?.provenance?.parameters as Record<string, any> | undefined)?.voice;

        const resolvedStemId = (() => {
          const candidate = takes.find((take) => take.id === selectedTrackId);
          const id = candidate ? source(candidate, tracks) : selectedTrackId;
          if (!id) throw new Error('The source lane is unavailable');
          return id !== 'master' ? id : undefined;
        })();

        let endpoint = '/api/editing/edit';
        const flowEditNMax = Number(parameters.flowEditNMax);
        const retakeVariance = Number(parameters.retakeVariance);
        const batchSize = Number(parameters.batchSize);
        let payload: Record<string, any> = {
          songId: song.id,
          stemId: resolvedStemId,
          userAddress: activeAddress,
          modelQuality: resolvedQuality,
          bpm: activeBpm,
          keyScale: activeKeyScale,
          timeSignature: activeTimeSignature,
          vocalLanguage: vocalLanguage || undefined,
          globalCaption: task === 'remix' || task === 'extract' ? undefined : globalCaption || undefined,
          ...(typeof parameters.qualityTier === 'string' && parameters.qualityTier
            ? { qualityTier: parameters.qualityTier }
            : {}),
          ...(typeof parameters.separatorModel === 'string' && parameters.separatorModel
            ? { separatorModel: parameters.separatorModel }
            : {}),
          ...(typeof parameters.separatorMode === 'string' && parameters.separatorMode
            ? { separatorMode: parameters.separatorMode }
            : {}),
          ...(Number.isFinite(batchSize) && batchSize >= 1 && batchSize <= 4
            ? { batchSize: Math.round(batchSize) }
            : {}),
          ...(Number.isFinite(flowEditNMax) && flowEditNMax > 0
            ? { flowEditMorph: true, flowEditNMax }
            : {}),
          ...(Number.isFinite(retakeVariance) && retakeVariance >= 0
            ? { retakeVariance }
            : {}),
          ...(baseVoice?.voiceId
            ? {
                voiceId: baseVoice.voiceId,
                voiceMode: baseVoice.voiceMode,
                voiceCoverStrength: baseVoice.voiceCoverStrength,
                refAudioUrl: baseVoice.refAudioUrl,
              }
            : {}),
          ...Object.fromEntries(
            Object.entries(parameters).filter(([key]) => editing.parameters[key]?.tasks?.includes(task)),
          ),
        };
        if (typeof payload.trackClasses === 'string') {
          payload.trackClasses = payload.trackClasses
            .split(',')
            .map((value: string) => value.trim())
            .filter(Boolean);
        }

        if (task === 'edit' && !selection) throw new Error('Select a section to edit');
        const selectedTake = takes.find((take) => take.id === selectedTrackId);
        const sourceRegion = selection && selectedTake ? sourceInterval(selectedTake, tracks, selection) : selection;
        const start = sourceRegion?.start;
        const end = sourceRegion?.end;

        const mountedOverlayIds = tracks
          .filter(
            (t) =>
              t.id === t.activeTakeId &&
              !t.muted &&
              takes.some(
                (tk) =>
                  tk.id === t.id &&
                  !tk.provenance?.mergedInto &&
                  (!tk.stem_id || tk.provenance?.target === 'master'),
              ),
          )
          .map((t) => t.id);

        if (selectedTake && task !== 'lego') {
          payload.sourceTakeId = selectedTake.id;
          payload.srcAudioUrl = selectedTake.url;
        } else if (!payload.stemId && task !== 'lego' && (mountedOverlayIds.length > 0 || st.originals.length > 0)) {
          try {
            const compositeAudio = await dawEngine.render(['master', ...mountedOverlayIds], duration, true);
            const upload = await uploadWav(song.id, compositeAudio, 'master-composite.wav');
            const uploaded = await upload.json();
            if (upload.ok && uploaded.url) {
              payload.srcAudioUrl = uploaded.url;
            }
          } catch (err) {
            throw new Error(err instanceof Error ? err.message : 'Failed to render track audio');
          }
        }

        if (task === 'edit') {
          endpoint = '/api/editing/edit';
          payload = {
            ...payload,
            prompt: prompt.trim() ? prompt.trim() : undefined,
            lyrics: lyrics.trim() ? lyrics : undefined,
            start,
            end,
            editMode,
            editStrength,
            editCrossfadeSec:
              typeof parameters.editCrossfadeSec === 'number' ? parameters.editCrossfadeSec : undefined,
          };
        } else if (task === 'lego') {
          if (!instrument.trim()) throw new Error('Enter the instrument to add');
          if (!prompt.trim()) throw new Error('Describe the new part');
          const replacementOverlayIds = mountedOverlayIds.filter((id) => {
            const tk = takes.find((t) => t.id === id);
            return tk && tk.task !== 'lego';
          });
          const effectiveLegoIds = legoContextTrackIds.includes('master')
            ? Array.from(new Set([...legoContextTrackIds, ...replacementOverlayIds]))
            : legoContextTrackIds;
          const useDefaultMaster =
            effectiveLegoIds.length === 1 && effectiveLegoIds[0] === 'master' && st.originals.length === 0;
          let legoSrcUrl: string | undefined;
          if (!useDefaultMaster) {
            const audio = await dawEngine.render(effectiveLegoIds, duration, true);
            const upload = await uploadWav(song.id, audio, 'reference.wav');
            const uploaded = await upload.json();
            if (!upload.ok || !uploaded.url) throw new Error(uploaded.error || 'Could not save reference audio');
            legoSrcUrl = uploaded.url;
          }
          const isVocalInstrument = instrument.trim() === 'vocals' || instrument.trim() === 'backing_vocals';
          endpoint = '/api/editing/layer';
          payload = {
            ...payload,
            stemId: undefined,
            ...(legoSrcUrl ? { srcAudioUrl: legoSrcUrl } : {}),
            trackName: instrument.trim(),
            prompt: prompt.trim(),
            lyrics: isVocalInstrument ? (lyrics.trim() ? lyrics : undefined) : '[Instrumental]',
            vocalLanguage: vocalLanguage || undefined,
            globalCaption: globalCaption || undefined,
            start,
            end,
            audioDuration: duration,
            legoContextTrackIds,
          };
        } else if (task === 'complete') {
          if (!prompt.trim()) throw new Error('Describe the accompaniment');
          const defaultCompleteClasses = editing.completePresets?.[0]?.trackClasses;
          endpoint = '/api/editing/apply';
          payload = {
            ...payload,
            task: 'complete',
            prompt: prompt.trim(),
            lyrics: lyrics.trim() ? lyrics : undefined,
            trackClasses:
              Array.isArray(payload.trackClasses) && payload.trackClasses.length > 0
                ? payload.trackClasses
                : defaultCompleteClasses,
            start,
            end,
            audioDuration: duration,
          };
        } else if (task === 'extend') {
          endpoint = '/api/editing/extend';
          payload = {
            ...payload,
            prompt: prompt.trim() ? prompt.trim() : undefined,
            lyrics: lyrics.trim() ? lyrics : undefined,
            start,
            end,
            audioDuration: targetDuration,
          };
        } else if (task === 'remix') {
          if (!prompt.trim()) throw new Error('Describe the remix style');
          endpoint = '/api/editing/remix';
          payload = {
            ...payload,
            prompt: prompt.trim(),
            lyrics: lyrics.trim() ? lyrics : undefined,
            start,
            end,
            remixStrength,
            remixMode,
          };
        } else if (task === 'extract') {
          const normalizedStem = (stemType && stemType !== 'all' ? stemType : 'vocals').trim().toLowerCase();
          endpoint = '/api/editing/extract';
          payload = {
            ...payload,
            task: 'extract',
            trackName: normalizedStem,
            start,
            end,
          };
        }

        const res = await submitEdit(endpoint, payload, activeAddress);
        if (!res.ok) {
          if (res.status === 402) {
            useDawStore.setState((state) => ({
              operations: state.operations.filter((item) => item.id !== operation),
            }));
            if (!retry && (await openGate({ steps: ['terms', 'funding'], reason: 'Session budget exhausted' }))) {
              return handleApplyEdit(true);
            }
            return;
          }
          const err = await res.json();
          throw new Error(err.error || `Could not start ${taskLabel(task)}`);
        }

        const data = await res.json();
        if (scope !== scopeRef.current) return;
        onClearTaskPrompt(submittedTask);
        useDawStore.setState((state) => ({
          operations: state.operations.map((item) =>
            item.id === operation
              ? { ...item, id: data.taskId ?? operation, status: data.status, stemId: data.stemId }
              : item,
          ),
        }));
        if (data.status === 'ready') {
          setProgress(100);
          await showResult(data);
          useDawStore.setState((state) => ({
            operations: state.operations.filter((item) => item.id !== (data.taskId ?? operation)),
          }));
          return;
        }
        toast.success(
          useDawStore.getState().operations.length > 1 ? `Queued ${taskLabel(task)}` : 'Processing audio...',
        );
        if (data.taskId) {
          pollTask({ taskId: data.taskId, task: data.task, stemId: data.stemId }, activeAddress);
        }
      } catch (err: unknown) {
        if (scope !== scopeRef.current) return;
        useDawStore.setState((state) => ({
          operations: state.operations.filter((item) => item.id !== operation),
        }));
        toast.error(err instanceof Error ? err.message : 'Failed to process audio');
      }
    },
    [
      addressRef,
      scopeRef,
      editing,
      task,
      selectedQuality,
      prompt,
      parameters,
      stemType,
      remixStrength,
      remixMode,
      editMode,
      editStrength,
      instrument,
      targetDuration,
      selectedTrackId,
      song,
      onClearTaskPrompt,
      showResult,
      pollTask,
    ],
  );

  return {
    activeOpCount,
    isSeparating,
    progress,
    setProgress,
    handleIsolateStems,
    handleApplyEdit,
    abortAllStreams,
  };
}

export function useOriginalityCheck(song: Song) {
  const queryClient = useQueryClient();
  const checkState = useCheck(song.id, true, song.creator);
  const [isCheckModalOpen, setIsCheckModalOpen] = useState(false);
  const [isRenderingCheckAudio, setIsRenderingCheckAudio] = useState(false);
  const prevSongUrlRef = useRef<string>(song.url);

  useEffect(() => {
    if (prevSongUrlRef.current && prevSongUrlRef.current !== song.url) {
      void queryClient.invalidateQueries({ queryKey: ['check', song.id] });
    }
    prevSongUrlRef.current = song.url;
  }, [song.id, song.url, queryClient]);

  const handleRunOriginalityCheck = useCallback(
    async (scope: Scope) => {
      const st = useDawStore.getState();
      const masterTrack = st.tracks.find((t) => t.id === 'master');
      const activeOverlayIds = st.tracks
        .filter((t) => {
          if (t.id === 'master') return false;
          if (t.mounted === false || t.muted || t.mixer?.muted) return false;
          const hasClips = t.clips.length > 0;
          const hasSynth =
            (t.type === 'pianoroll' && Boolean(t.pianoRollNotes?.length)) ||
            (t.type === 'sequencer' && Boolean(t.sequencerVoices?.some((v) => !v.muted && v.steps?.some(Boolean)))) ||
            (t.type === 'strudel' && Boolean(t.strudelCode?.trim()));
          return hasClips || hasSynth;
        })
        .map((t) => t.id);

      const hasUnmergedEdits =
        isMasterLocallyModified({
          tracks: st.tracks,
          sectionEdits: st.sectionEdits,
          duration: st.duration,
        }) ||
        activeOverlayIds.length > 0 ||
        st.originals.length > 0;

      if (!hasUnmergedEdits) {
        return checkState.run({ songId: song.id, scope });
      }

      const masterMuted = Boolean(masterTrack?.muted || masterTrack?.mixer?.muted);
      const renderIds = masterMuted ? activeOverlayIds : ['master', ...activeOverlayIds];
      if (renderIds.length === 0) {
        return checkState.run({ songId: song.id, scope });
      }

      const renderDuration = Math.max(
        st.duration || song.duration || 0,
        ...st.tracks
          .filter((t) => renderIds.includes(t.id))
          .flatMap((t) => t.clips.map((c) => c.startTime + c.duration)),
      );

      setIsRenderingCheckAudio(true);
      try {
        const compositeAudio = await dawEngine.render(renderIds, renderDuration, true);
        const upload = await uploadWav(song.id, compositeAudio, 'arrangement-check.wav');
        const uploaded = await upload.json().catch(() => null);
        if (!upload.ok || !uploaded?.url) {
          throw new Error(uploaded?.error || 'Could not upload rendered arrangement');
        }
        return await checkState.run({ songId: song.id, scope, sourceUrl: uploaded.url });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not prepare arrangement for check');
        return null;
      } finally {
        setIsRenderingCheckAudio(false);
      }
    },
    [song.id, song.duration, checkState],
  );

  const handleSeekFromReport = useCallback(
    (start: number, end: number) => {
      const st = useDawStore.getState();
      const totalDur = Math.max(1, st.duration > 0 ? st.duration : song.duration || 60);
      const clampedStart = Math.max(0, Math.min(totalDur, start));
      const clampedEnd = Math.max(clampedStart + 0.1, Math.min(totalDur, end));
      dawEngine.seek(clampedStart);
      st.setPlayhead(clampedStart, true);
      st.setSelection({
        start: Number(clampedStart.toFixed(3)),
        end: Number(clampedEnd.toFixed(3)),
      });
    },
    [song.duration],
  );

  return {
    checkState,
    isCheckModalOpen,
    setIsCheckModalOpen,
    isRenderingCheckAudio,
    handleRunOriginalityCheck,
    handleSeekFromReport,
  };
}
