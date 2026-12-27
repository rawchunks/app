import type { StateCreator } from 'zustand';
import { toast } from 'sonner';
import { api } from '../../api/client';
import { uploadWav } from '../../api/editing';
import { keys } from '../../api/keys';
import { getSongsQueryClient, patchCachedSongRecord } from '../../api/songs';
import { watch } from '../../api/stream';
import { extractPeaksFromUrl, readPeaks } from '../../audio/peaks';
import { openGate } from '../../gate';
import { readCachedAccount, resolveAccountStorageKey } from '../../storage/account';
import { readProject, writeProject } from '../../storage/project';
import { dawEngine } from '../engine';
import { wclapHost } from '../wclap';
import {
  clips,
  extractTakeIdFromLaneId,
  interval,
  isBase,
  isFullSongTake,
  isLayerTake,
  isMasterTargetTake,
  masterArrangement,
  pending,
  pruneStaleTakeLanes,
  retained,
  source,
  sourceInterval,
} from '../takes';
import {
  DEFAULT_FX,
  createDefaultBus,
  createDefaultSpatial,
  isIdentityWaveSculpt,
  isMasterClipsModified,
  isMasterLocallyModified,
  isRangeCoveredByIntervals,
  isSectionEditModified,
  isTrackBusModified,
  isTrackDevicesModified,
  isTrackFxModified,
  isTrackMixerModified,
  subtractInterval,
  type Commit,
  type DAWState,
  type DAWTrack,
  type DSPFxConfig,
  type HistorySnapshot,
  type SectionEditRegion,
  type StemRefreshTask,
  type Take,
} from '../types';
import {
  captureHistorySnapshot,
  getActiveMasterTakeId,
  MAX_HISTORY,
  type HistoryRuntime,
} from './history';
import { trimSectionEditsForRange } from './sections';

export interface WatcherRegistry {
  has: (taskId: string) => boolean;
  register: (taskId: string, controller: AbortController) => void;
  release: (taskId: string, controller: AbortController) => void;
  abortAll: () => void;
  size: () => number;
}

export function createWatcherRegistry(): WatcherRegistry {
  const controllers = new Map<string, AbortController>();
  return {
    has: (taskId) => controllers.has(taskId),
    register: (taskId, controller) => {
      controllers.set(taskId, controller);
    },
    release: (taskId, controller) => {
      if (controllers.get(taskId) === controller) {
        controllers.delete(taskId);
      }
    },
    abortAll: () => {
      for (const controller of controllers.values()) {
        controller.abort();
      }
      controllers.clear();
    },
    size: () => controllers.size,
  };
}

function resolveLatestMasterCommitId(commits: readonly Commit[]): string | null {
  return (
    commits.find((c) => Boolean((c.timeline_snapshot as Record<string, unknown> | undefined)?.action))?.id ??
    commits[0]?.id ??
    null
  );
}

function buildResetMasterTrack(
  track: DAWTrack,
  nextMasterUrl: string,
  nextTakeId: string,
  nextDuration: number,
  resetMixer: { volume: number; pan: number; muted: boolean; solo: boolean },
  resetFx: DSPFxConfig,
): DAWTrack {
  return {
    ...track,
    activeTakeId: nextTakeId,
    activeVersionTakeId: null,
    originalUrl: nextMasterUrl,
    volume: 1.0,
    pan: 0,
    muted: false,
    solo: false,
    mixer: resetMixer,
    fx: resetFx,
    devices: [],
    bus: createDefaultBus(),
    spatial: createDefaultSpatial(),
    sculpt: undefined,
    takeLanes: [],
    takeLanesExpanded: false,
    clips: [
      {
        id: 'clip-master',
        name: 'Master Output',
        url: nextMasterUrl,
        startTime: 0,
        offset: 0,
        duration: nextDuration,
      },
    ],
  };
}

export type RemoteSlice = Pick<
  DAWState,
  | 'mergeMasterEdits'
  | 'mergeTakes'
  | 'activateTake'
  | 'deleteTake'
  | 'extractCurrentSection'
  | 'revertToOriginalMaster'
  | 'watchStemRefreshTasks'
>;

export function createRemoteSlice(
  history: HistoryRuntime,
  watchers: WatcherRegistry,
): StateCreator<DAWState, [], [], RemoteSlice> {
  return (set, get) => {
    /**
     * Unified post-merge / post-activation master commit pipeline shared across
     * `mergeMasterEdits`, `mergeTakes`, and `activateTake`.
     */
    const applyMergedMaster = async (opts: {
      songId: string;
      nextMasterUrl: string | null;
      nextMasterTakeId: string | null;
      nextDuration: number;
      takes: Take[];
      commits: Commit[];
      stems: any[];
      refreshTasks?: StemRefreshTask[];
      sectionEdits: SectionEditRegion[];
      originals?: { start: number; end: number }[];
      historyUpdate?: { past: HistorySnapshot[]; future: HistorySnapshot[] };
      mergedLaneIds?: Set<string>;
      stopAudition?: boolean;
      removeTakeTrackId?: string;
      syncOriginals?: boolean;
      beforeStateApply?: () => Promise<void>;
      reconcileDecodedDuration?: boolean;
    }): Promise<void> => {
      const resetMixer = { volume: 1.0, pan: 0, muted: false, solo: false };
      const resetFx: DSPFxConfig = structuredClone(DEFAULT_FX);

      await history.runApplyingAsync(async () => {
        if (opts.beforeStateApply) {
          await opts.beforeStateApply();
        }
        const removedOverlayIds: string[] = [];
        set((current) => {
          const mappedTracks = current.tracks.map((track) => {
            if (track.id === 'master' && opts.nextMasterUrl && opts.nextMasterTakeId) {
              return buildResetMasterTrack(
                track,
                opts.nextMasterUrl,
                opts.nextMasterTakeId,
                opts.nextDuration,
                resetMixer,
                resetFx,
              );
            }
            if (opts.mergedLaneIds?.has(track.id) && track.type === 'stem') {
              return {
                ...track,
                ...(track.activeVersionId ? { activeVersionId: undefined, activeVersionTakeId: null } : {}),
                takeLanes: [],
                takeLanesExpanded: false,
              };
            }
            return track;
          });
          const surviving = retained(mappedTracks, opts.takes);
          for (const tr of mappedTracks) {
            if (!surviving.includes(tr)) removedOverlayIds.push(tr.id);
          }
          const prunedTracks = pruneStaleTakeLanes(surviving, opts.takes, opts.nextDuration, {
            authoritative: true,
          });
          const nextAutomationLanes =
            opts.nextMasterUrl && opts.nextMasterTakeId
              ? current.automationLanes.filter((lane) => lane.trackId !== 'master')
              : current.automationLanes;
          return {
            takes: opts.takes,
            commits: opts.commits,
            duration: opts.nextDuration,
            originalMasterUrl: opts.nextMasterUrl || current.originalMasterUrl,
            sectionEdits: opts.sectionEdits,
            automationLanes: nextAutomationLanes,
            ...(opts.originals !== undefined ? { originals: opts.originals } : {}),
            ...(opts.historyUpdate ? opts.historyUpdate : {}),
            tracks: prunedTracks,
            selectedTrackId: 'master',
            isPlaying: false,
          };
        });
        for (const removedId of removedOverlayIds) {
          dawEngine.disposeTrack(removedId);
        }

        if (opts.nextMasterUrl && opts.nextMasterTakeId) {
          wclapHost.destroyTrack('master');
          dawEngine.clearAutomation('master');
          dawEngine.syncSectionEdits(opts.sectionEdits);
          dawEngine.updateTrackFx('master', resetFx);
          dawEngine.updateTrackDevices('master', []);
          dawEngine.updateTrackBus('master', createDefaultBus());
          dawEngine.updateTrackSpatial('master', createDefaultSpatial());
          dawEngine.updateTrackMixer('master', resetMixer);
          const updatedMaster = get().tracks.find((t) => t.id === 'master');
          if (updatedMaster) {
            dawEngine.syncTrackClips(updatedMaster);
            dawEngine.applyTrackSculpt('master');
          }
          if (opts.syncOriginals) {
            dawEngine.syncOriginals();
          }
        }
        if (opts.stopAudition) {
          dawEngine.stopAuditionTake();
        }
        if (
          opts.removeTakeTrackId &&
          get().tracks.some(
            (track) => track.id === opts.removeTakeTrackId && track.activeTakeId === opts.removeTakeTrackId,
          )
        ) {
          get().removeTrack(opts.removeTakeTrackId);
        }
        get().syncStems(opts.stems);
      });

      // Cohesively sync songCache, React Query caches, and persisted localStorage project snapshot
      const queryClient = getSongsQueryClient();
      const songUpdates: Record<string, unknown> = {};
      if (opts.nextMasterUrl) songUpdates.url = opts.nextMasterUrl;
      if (Number.isFinite(opts.nextDuration) && opts.nextDuration > 0) songUpdates.duration = opts.nextDuration;
      patchCachedSongRecord(opts.songId, songUpdates, queryClient);
      if (queryClient) {
        queryClient.setQueryData(keys.history.song(opts.songId), {
          takes: opts.takes,
          commits: opts.commits,
          stems: opts.stems,
          ...(Array.isArray(opts.refreshTasks) ? { stemRefreshTasks: opts.refreshTasks } : {}),
        });
      }
      const cachedAcc = readCachedAccount();
      const storageOwner = resolveAccountStorageKey(cachedAcc?.address || cachedAcc?.svmAddress || 'public') || 'public';
      const existingProj = readProject(opts.songId, storageOwner);
      if (existingProj?.song) {
        writeProject(
          {
            ...existingProj,
            song: {
              ...existingProj.song,
              ...(opts.nextMasterUrl ? { url: opts.nextMasterUrl } : {}),
              ...(Number.isFinite(opts.nextDuration) && opts.nextDuration > 0 ? { duration: opts.nextDuration } : {}),
            },
            stems: opts.stems,
            takes: opts.takes,
            commits: opts.commits,
          },
          storageOwner,
        );
      }

      if (Array.isArray(opts.refreshTasks) && opts.refreshTasks.length > 0) {
        get().watchStemRefreshTasks(opts.songId, opts.refreshTasks);
      }

      if (opts.nextMasterUrl) {
        void extractPeaksFromUrl(opts.nextMasterUrl, 256, 'high').catch(() => {});
        await dawEngine
          .loadClip('master', 'clip-master', opts.nextMasterUrl, 0, 0, opts.nextDuration)
          .catch(() => {});

        if (opts.reconcileDecodedDuration && get().songId === opts.songId) {
          const decoded = dawEngine.getClipAudioBuffer('master', 'clip-master');
          if (decoded && decoded.duration > 0 && Math.abs(decoded.duration - get().duration) > 0.15) {
            const exactDur = decoded.duration;
            history.runApplying(() => {
              set((cur) => ({
                duration: exactDur,
                tracks: cur.tracks.map((tr) =>
                  tr.id === 'master'
                    ? {
                        ...tr,
                        clips: tr.clips.map((c, idx) => (idx === 0 ? { ...c, duration: exactDur } : c)),
                      }
                    : tr,
                ),
              }));
              const m = get().tracks.find((tr) => tr.id === 'master');
              if (m) dawEngine.syncTrackClips(m);
            });
          }
        }
      }
    };

    return {
      watchStemRefreshTasks: (songId, tasks, fallbackUserAddress) => {
        if (!songId || !Array.isArray(tasks) || tasks.length === 0 || get().songId !== songId) return;
        for (const item of tasks) {
          if (!item) continue;
          if (item.status === 'ready') {
            if (Array.isArray(item.stems) && item.stems.length > 0 && get().songId === songId) {
              get().syncStems(item.stems);
            }
            continue;
          }
          if (!item.taskId || item.status === 'error') continue;
          const userAddress = item.userAddress || fallbackUserAddress || '';
          if (!userAddress) continue;
          if (watchers.has(item.taskId)) continue;
          const controller = new AbortController();
          watchers.register(item.taskId, controller);
          const taskKind = item.task || 'extract';
          const initialStatus: 'pending' | 'processing' =
            item.status === 'processing' ? 'processing' : 'pending';
          set((state) => ({
            operations: state.operations.some((op) => op.id === item.taskId)
              ? state.operations
              : [...state.operations, { id: item.taskId, task: taskKind, status: initialStatus, isolate: true }],
          }));
          const query = new URLSearchParams({ songId, task: taskKind, userAddress });
          void (async () => {
            try {
              await watch(
                `/api/editing/events/${encodeURIComponent(item.taskId)}?${query}`,
                controller.signal,
                async (data) => {
                  if (get().songId !== songId) return true;
                  if (!data || !data.status) return false;
                  if (data.status === 'error') return true;
                  if (data.status === 'ready') {
                    if (!data.stale && Array.isArray(data.stems) && data.stems.length > 0) {
                      get().syncStems(data.stems);
                    }
                    return true;
                  }
                  set((state) => ({
                    operations: state.operations.map((op) =>
                      op.id === item.taskId
                        ? {
                            ...op,
                            status: data.status,
                            ...(typeof data.progress === 'number' ? { progress: data.progress } : {}),
                          }
                        : op,
                    ),
                  }));
                  return false;
                },
              );
            } catch {
              // Non-fatal: backend still completes stem refresh in background
            } finally {
              watchers.release(item.taskId, controller);
              if (get().songId === songId) {
                set((state) => ({ operations: state.operations.filter((op) => op.id !== item.taskId) }));
              }
            }
          })();
        }
      },

      mergeMasterEdits: async () => {
        const state = get();
        if (state.pendingTake || !isMasterLocallyModified(state)) return;
        const master = state.tracks.find((t) => t.id === 'master');
        const modifiedSections = state.sectionEdits.filter((e) => isSectionEditModified(e));
        const hasWholeMasterEdits = Boolean(
          master &&
            (!isIdentityWaveSculpt(master.sculpt) ||
              master.clips.some((c) => !isIdentityWaveSculpt(c.sculpt)) ||
              isMasterClipsModified(master, state.duration) ||
              isTrackFxModified(master) ||
              isTrackDevicesModified(master) ||
              isTrackBusModified(master) ||
              Boolean(master.spatial?.enabled) ||
              isTrackMixerModified(master)),
        );
        const isSingleSectionOnly = !hasWholeMasterEdits && modifiedSections.length === 1;
        const totalDur = Math.max(
          state.duration,
          ...(master?.clips.map((c) => c.startTime + c.duration) ?? [0]),
        );
        const region = isSingleSectionOnly
          ? modifiedSections[0].region
          : { start: 0, end: totalDur > 0 ? totalDur : state.duration };
        if (!region || region.end <= region.start + 0.01) return;

        const songId = state.songId;
        const prevMasterTakeId = getActiveMasterTakeId(state);
        const preMergeSnap = captureHistorySnapshot(state);
        set({ pendingTake: 'master-edits' });
        try {
          const rendered = await dawEngine.render(['master'], region.end, true, region.start);
          const upload = await uploadWav(songId, rendered, 'master.wav');
          const data = await upload.json();
          if (!upload.ok || !data.url) throw new Error(data.error || 'Could not save the master mix');
          const compedMasterTakeIds = Array.from(
            new Set(
              (master?.takeLanes ?? [])
                .map((lane) => extractTakeIdFromLaneId(lane.id))
                .filter((id): id is string => {
                  if (!id || id.startsWith('paste-')) return false;
                  const tk = state.takes.find((item) => item.id === id);
                  return Boolean(tk && pending(tk) && isMasterTargetTake(tk));
                }),
            ),
          );
          const response = await api.fetch('/api/editing/activate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              songId,
              takeId: compedMasterTakeIds[0] ?? 'master',
              action: 'merge',
              composition: {
                takeIds: compedMasterTakeIds,
                layerNames: [isSingleSectionOnly ? 'section_mix' : 'master_mix'],
                placements: compedMasterTakeIds.map((takeId) => ({ takeId, shift: 0 })),
                region,
                audioOffset: 0,
                original: true,
                commitId: resolveLatestMasterCommitId(state.commits),
                srcAudioUrl: data.url,
              },
            }),
          });
          const result = await response.json();
          if (!response.ok || !result.success) throw new Error(result.error || 'Could not merge the master edits');
          const historyRes = await api.fetch(`/api/editing/history/${encodeURIComponent(songId)}`);
          if (!historyRes.ok) throw new Error('Could not refresh the saved master');
          const project = await historyRes.json();
          if (get().songId !== songId) return;

          const nextDuration = result.take.provenance?.outputDuration ?? state.duration;
          const serverUndoPast: HistorySnapshot[] =
            prevMasterTakeId && prevMasterTakeId !== result.take.id
              ? [{ ...preMergeSnap, serverMasterTakeId: prevMasterTakeId }]
              : [];
          const refreshTasks =
            Array.isArray(result.stemRefreshTasks) && result.stemRefreshTasks.length > 0
              ? result.stemRefreshTasks
              : project.stemRefreshTasks;

          await applyMergedMaster({
            songId,
            nextMasterUrl: result.take.url ?? null,
            nextMasterTakeId: result.take.id ?? null,
            nextDuration,
            takes: project.takes,
            commits: project.commits,
            stems: project.stems,
            refreshTasks,
            sectionEdits: [],
            historyUpdate: { past: serverUndoPast, future: [] },
          });
          toast.success(isSingleSectionOnly ? 'Section merged' : 'Master edits merged');
        } catch (error) {
          toast.error(error instanceof Error ? error.message : 'Could not merge the master edits');
        } finally {
          if (get().songId === songId) set({ pendingTake: null });
        }
      },

      mergeTakes: async (takeIds, selectedRegion) => {
        const state = get();
        if (state.pendingTake) return;
        if (!takeIds.length) {
          if (isMasterLocallyModified(state)) {
            await get().mergeMasterEdits();
          }
          return;
        }
        const takeCandidates = takeIds
          .map((id) => state.takes.find((take) => take.id === id))
          .filter((take): take is Take => Boolean(take));
        const laneTracksToMerge = takeIds
          .filter((id) => !state.takes.some((take) => take.id === id))
          .map((id) => state.tracks.find((track) => track.id === id && track.id !== 'master'))
          .filter((track): track is DAWTrack => Boolean(track));
        if (takeCandidates.length + laneTracksToMerge.length !== takeIds.length) return;
        if (
          takeCandidates.length === 1 &&
          laneTracksToMerge.length === 0 &&
          !takeCandidates[0].id.startsWith('paste-') &&
          !isMasterTargetTake(takeCandidates[0])
        ) {
          return get().activateTake(takeCandidates[0].id, 'merge');
        }

        const solo = state.tracks.some((track) => track.solo);
        if (
          takeCandidates.some((take) => {
            const track = state.tracks.find((t) => t.id === take.id);
            return !track || track.muted || (solo && !track.solo);
          })
        ) {
          toast.error('Enable the selected layers and clear other lane solos before merging');
          return;
        }

        if (laneTracksToMerge.length > 0) {
          for (const track of state.tracks) {
            if (track.solo) {
              get().updateTrackMixer(track.id, { solo: false });
            }
          }
          for (const lane of laneTracksToMerge) {
            if (lane.muted || lane.mounted === false) {
              get().toggleTrackMounted(lane.id, true);
            }
          }
        }

        const placements = takeCandidates.map((take) => {
          const track = state.tracks.find((t) => t.id === take.id && t.activeTakeId === take.id);
          const clip = track?.clips[0];
          return {
            takeId: take.id,
            shift: clip ? clip.startTime - (clip.origin ?? clips(take, state.duration)[0].startTime) : 0,
          };
        });
        const ranges = takeCandidates.flatMap(
          (take) =>
            state.tracks
              .find((track) => track.id === take.id)
              ?.clips.map((clip) => ({ start: clip.startTime, end: clip.startTime + clip.duration })) ?? [
              interval(take, state.duration),
            ],
        );
        const hadMasterEdits = isMasterLocallyModified(state);
        const region =
          selectedRegion ??
          (takeCandidates.length > 0 && laneTracksToMerge.length === 0 && !hadMasterEdits
            ? {
                start: Math.min(...ranges.map((range) => range.start)),
                end: Math.max(...ranges.map((range) => range.end)),
              }
            : { start: 0, end: Math.max(state.duration, ...ranges.map((range) => range.end)) });

        const songId = state.songId;
        const prevMasterTakeId = getActiveMasterTakeId(state);
        const preMergeSnap = captureHistorySnapshot(state);
        const masterTrack = state.tracks.find((track) => track.id === 'master');
        const extendClips = takeCandidates
          .filter((take) => take.task === 'extend')
          .flatMap(
            (take) =>
              state.tracks
                .find((track) => track.id === take.id)
                ?.clips.map((clip) => ({ startTime: clip.startTime, duration: clip.duration })) ?? [],
          );
        const includeMasterInRegion =
          !masterTrack?.muted &&
          (extendClips.length > 0 || !isRangeCoveredByIntervals(state.originals, region.start, region.end));

        set({ pendingTake: takeIds[0] });
        try {
          const ids = includeMasterInRegion ? ['master', ...takeIds] : [...takeIds];
          const renderDuration =
            extendClips.length > 0
              ? Math.max(masterArrangement(state.duration, extendClips).duration, region.end)
              : region.end;
          const rendered = await dawEngine.render(ids, renderDuration, true, region.start);
          const upload = await uploadWav(songId, rendered, 'master.wav');
          const data = await upload.json();
          if (!upload.ok || !data.url) throw new Error(data.error || 'Could not save the selected section');
          const backendTakeCandidates = takeCandidates.filter((t) => !t.id.startsWith('paste-'));
          const localPasteTakes = takeCandidates.filter((t) => t.id.startsWith('paste-'));
          const layerNames = [
            ...laneTracksToMerge.map((track) => {
              const raw = (track.stemType || track.layerName || track.name || 'other').trim().toLowerCase();
              let out = '';
              let prevSpace = false;
              for (let i = 0; i < raw.length; i += 1) {
                const c = raw.charCodeAt(i);
                if (c === 32 || c === 9 || c === 10 || c === 13) {
                  if (!prevSpace && out.length > 0) {
                    out += '_';
                    prevSpace = true;
                  }
                } else {
                  out += raw[i];
                  prevSpace = false;
                }
              }
              return out || 'other';
            }),
            ...localPasteTakes.map(() => 'sample'),
          ];
          const compositionPayload = {
            takeIds: backendTakeCandidates.map((t) => t.id),
            ...(layerNames.length > 0 ? { layerNames } : {}),
            placements: placements.filter((p) => !p.takeId.startsWith('paste-')),
            region,
            audioOffset: 0,
            original: includeMasterInRegion,
            commitId: resolveLatestMasterCommitId(state.commits),
            srcAudioUrl: data.url,
          };
          const response = await api.fetch('/api/editing/activate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              songId,
              takeId: backendTakeCandidates[0]?.id ?? laneTracksToMerge[0]?.id ?? 'master',
              action: 'merge',
              composition: compositionPayload,
            }),
          });
          const result = await response.json();
          if (!response.ok || !result.success) throw new Error(result.error || 'Could not merge the section');
          const historyRes = await api.fetch(`/api/editing/history/${encodeURIComponent(songId)}`);
          if (!historyRes.ok) throw new Error('Could not refresh the saved master');
          const project = await historyRes.json();
          if (get().songId !== songId) return;

          const nextDuration = result.take.provenance?.outputDuration ?? state.duration;
          const coversWholeMaster = region.start <= 0.01 && region.end >= state.duration - 0.1;
          const serverUndoPast: HistorySnapshot[] =
            prevMasterTakeId && prevMasterTakeId !== result.take.id
              ? [{ ...preMergeSnap, serverMasterTakeId: prevMasterTakeId }]
              : [];
          const mergedTakeIdsSet = new Set(takeIds);
          const remainingTakes = [
            ...project.takes,
            ...get().takes.filter((t) => t.id.startsWith('paste-') && !mergedTakeIdsSet.has(t.id)),
          ];
          const mergedLaneIds = new Set(laneTracksToMerge.map((lane) => lane.id));
          const refreshTasks =
            Array.isArray(result.stemRefreshTasks) && result.stemRefreshTasks.length > 0
              ? result.stemRefreshTasks
              : project.stemRefreshTasks;

          await applyMergedMaster({
            songId,
            nextMasterUrl: result.take.url ?? null,
            nextMasterTakeId: result.take.id ?? null,
            nextDuration,
            takes: remainingTakes,
            commits: project.commits,
            stems: project.stems,
            refreshTasks,
            sectionEdits: coversWholeMaster
              ? []
              : trimSectionEditsForRange(get().sectionEdits, region.start, region.end, nextDuration),
            originals: subtractInterval(get().originals, region),
            historyUpdate: { past: serverUndoPast, future: [] },
            mergedLaneIds,
            syncOriginals: true,
            beforeStateApply: async () => {
              for (const take of takeCandidates) {
                const id = take.id;
                const track = get().tracks.find((t) => t.id === id);
                const refreshedTake = project.takes.find((t: Take) => t.id === id);
                if (!track) continue;
                if (!refreshedTake || refreshedTake.provenance?.mergedInto) {
                  get().removeTrack(id);
                } else {
                  const shift = placements.find((item) => item.takeId === id)!.shift;
                  const pendingClips = clips(refreshedTake, nextDuration).map((clip) => ({
                    ...clip,
                    origin: clip.startTime,
                    startTime: clip.startTime + shift,
                  }));
                  dawEngine.disposeTrack(id);
                  set((current) => ({
                    tracks: current.tracks.map((item) => (item.id === id ? { ...item, clips: pendingClips } : item)),
                  }));
                  for (const clip of pendingClips) {
                    await dawEngine.loadClip(id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
                  }
                }
              }
              for (const lane of laneTracksToMerge) {
                get().toggleTrackMounted(lane.id, false);
                get().resetTrackSculpt(lane.id);
              }
            },
          });
          toast.success('Section merged');
        } catch (error) {
          toast.error(error instanceof Error ? error.message : 'Could not merge the section');
        } finally {
          if (get().songId === songId) set({ pendingTake: null });
        }
      },

      activateTake: async (takeId, action = 'base', fromHistory = false) => {
        const target = get().takes.find((take) => take.id === takeId);
        if (!target) return;
        if (action === 'merge' && !isLayerTake(target) && !isFullSongTake(target) && isMasterTargetTake(target)) {
          return get().mergeTakes([takeId]);
        }
        if ((action === 'base' && isBase(target, get().tracks, get().takes)) || get().pendingTake) return;

        const songId = get().songId;
        const prevMasterTakeId = getActiveMasterTakeId(get());
        const preSwitchSnap = captureHistorySnapshot(get());
        set({ pendingTake: takeId });
        try {
          const response = await api.fetch('/api/editing/activate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ songId, stemId: target.stem_id ?? undefined, takeId, action }),
          });
          const result = await response.json();
          if (!response.ok || !result.success) throw new Error(result.error || 'Failed to select version');
          const historyRes = await api.fetch(`/api/editing/history/${encodeURIComponent(songId)}`);
          if (!historyRes.ok) throw new Error('Version saved, but the arrangement could not be refreshed');
          const project = await historyRes.json();
          if (get().songId !== songId) return;

          const nextMasterBase = project.takes.find((t: Take) => isMasterTargetTake(t) && t.is_active);
          const isMasterSwitch = Boolean(
            (isMasterTargetTake(result.take) || result.take?.task === 'text2music') && nextMasterBase,
          );
          const explicitDuration: number | null = isMasterSwitch
            ? (result.take?.provenance?.outputDuration ?? nextMasterBase.provenance?.outputDuration ?? null)
            : null;
          const cachedDur = isMasterSwitch ? readPeaks(nextMasterBase.url, 256)?.duration : undefined;
          const nextDuration = isMasterSwitch
            ? (explicitDuration ?? (cachedDur && cachedDur > 0 ? cachedDur : get().duration))
            : get().duration;

          const refreshTasks =
            Array.isArray(result.stemRefreshTasks) && result.stemRefreshTasks.length > 0
              ? result.stemRefreshTasks
              : project.stemRefreshTasks;

          const currentPast = get().past;
          const historyUpdate =
            isMasterSwitch && !fromHistory && prevMasterTakeId && prevMasterTakeId !== nextMasterBase.id
              ? {
                  past: [...currentPast.slice(-(MAX_HISTORY - 1)), { ...preSwitchSnap, serverMasterTakeId: prevMasterTakeId }],
                  future: [],
                }
              : undefined;

          await applyMergedMaster({
            songId,
            nextMasterUrl: isMasterSwitch ? nextMasterBase.url : null,
            nextMasterTakeId: isMasterSwitch ? nextMasterBase.id : null,
            nextDuration,
            takes: project.takes,
            commits: project.commits,
            stems: project.stems,
            refreshTasks,
            sectionEdits: isMasterSwitch ? [] : get().sectionEdits,
            originals: isMasterSwitch ? [] : undefined,
            historyUpdate,
            stopAudition: true,
            removeTakeTrackId: target.id,
            syncOriginals: isMasterSwitch,
            reconcileDecodedDuration: isMasterSwitch && explicitDuration == null,
          });

          if (!fromHistory) {
            toast.success(action === 'merge' ? 'Merged into track' : 'Base selected');
          }
        } catch (error) {
          toast.error(error instanceof Error ? error.message : 'Failed to select version');
        } finally {
          if (get().songId === songId) set({ pendingTake: null });
        }
      },

      deleteTake: async (takeId) => {
        const target = get().takes.find((take) => take.id === takeId);
        if (!target || get().pendingTake) return;
        if (target.is_active) {
          toast.error('Select another base before deleting this version');
          return;
        }
        if (target.id.startsWith('paste-')) {
          get().pushHistory();
          if (get().selectedTrackId === takeId) dawEngine.stopAuditionTake();
          dawEngine.disposeTrack(takeId);
          set((state) => ({
            takes: state.takes.filter((take) => take.id !== takeId),
            tracks: state.tracks.filter((track) => track.id !== takeId),
            selectedTrackId: state.selectedTrackId === takeId ? 'master' : state.selectedTrackId,
            selection: null,
          }));
          return;
        }
        const songId = get().songId;
        set({ pendingTake: takeId });
        try {
          const response = await api.fetch(`/api/editing/takes/${encodeURIComponent(takeId)}`, { method: 'DELETE' });
          const result = await response.json();
          if (!response.ok || !result.success) throw new Error(result.error || 'Failed to discard segment');
          if (get().songId !== songId) return;
          if (get().selectedTrackId === takeId) dawEngine.stopAuditionTake();
          if (get().tracks.some((track) => track.id === takeId && track.activeTakeId === takeId)) {
            get().removeTrack(takeId);
          }
          set((state) => {
            const nextTakes = state.takes.filter((take) => take.id !== takeId);
            const cleanedTracks = pruneStaleTakeLanes(
              state.tracks.map((track) => {
                if (track.activeVersionTakeId !== takeId) return track;
                const baseUrl =
                  track.originalUrl ||
                  (track.id === 'master' ? state.originalMasterUrl : undefined) ||
                  track.clips[0]?.url;
                const dur = state.duration > 0 ? state.duration : 60;
                return {
                  ...track,
                  activeVersionTakeId: track.id === 'master' ? null : 'ORG',
                  ...(baseUrl
                    ? {
                        clips: [
                          {
                            id: track.id === 'master' ? 'clip-master' : `clip-${track.id}`,
                            name: track.id === 'master' ? 'Master Output' : track.name,
                            url: baseUrl,
                            startTime: 0,
                            offset: 0,
                            duration: dur,
                          },
                        ],
                      }
                    : {}),
                };
              }),
              nextTakes,
              state.duration,
              { authoritative: true, forcePruneIds: new Set([takeId]) },
            );
            return {
              takes: nextTakes,
              tracks: cleanedTracks,
              selectedTrackId: state.selectedTrackId === takeId ? 'master' : state.selectedTrackId,
            };
          });
          get().syncLayerTracks();
        } catch (error) {
          toast.error(error instanceof Error ? error.message : 'Failed to discard segment');
        } finally {
          if (get().songId === songId) set({ pendingTake: null });
        }
      },

      extractCurrentSection: async (retry = false) => {
        const { selection, songId, selectedTrackId, tracks, takes } = get();
        if (!selection) return null;
        const candidate = takes.find((take) => take.id === selectedTrackId);
        const trackId = candidate ? source(candidate, tracks) : selectedTrackId;
        if (!tracks.some((track) => track.id === trackId)) {
          toast.error('Select a track before extracting');
          return null;
        }
        if (!(await openGate({ steps: ['login'] }))) return null;
        const operation = crypto.randomUUID();
        set((state) => ({
          operations: [...state.operations, { id: operation, task: 'extract', status: 'submitting' }],
        }));
        try {
          const response = await api.fetch('/api/editing/extract', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              songId,
              stemId: trackId === 'master' ? undefined : trackId,
              sourceTakeId: candidate?.id,
              srcAudioUrl: candidate?.url,
              ...(candidate ? sourceInterval(candidate, tracks, selection) : selection),
            }),
          });
          if (response.status === 402) {
            set((state) => ({ operations: state.operations.filter((item) => item.id !== operation) }));
            if (
              !retry &&
              (await openGate({ steps: ['login', 'funding'], reason: 'Out of credits. Add credits to continue.', force: true }))
            ) {
              return get().extractCurrentSection(true);
            }
            return null;
          }
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Failed to extract section');
          if (get().songId !== songId) return null;
          get().upsertTake(result.take);
          await get().toggleTake(result.take.id);
          set((state) => ({
            operations: state.operations.filter((item) => item.id !== operation),
            selectedTrackId: result.take.id,
            selection: interval(result.take, state.duration),
          }));
          return result.take;
        } catch (error) {
          set((state) => ({
            operations: state.operations.map((item) =>
              item.id === operation
                ? { ...item, status: 'error', error: error instanceof Error ? error.message : 'Extraction failed' }
                : item,
            ),
          }));
          toast.error(error instanceof Error ? error.message : 'Failed to extract section');
          return null;
        }
      },

      revertToOriginalMaster: async () => {
        const state = get();
        const original = state.takes.find((take) => take.task === 'text2music');
        if (original && !isBase(original, state.tracks, state.takes)) {
          await get().activateTake(original.id, 'base');
          return;
        }
        if (isMasterLocallyModified(get())) {
          get().resetMasterEdits();
        }
      },
    };
  };
}
