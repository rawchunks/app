import type { StateCreator } from 'zustand';
import { toast } from 'sonner';
import { extractBipolarPeaksFromUrl, readPeaks, seedResolvedPeaks } from '../../audio/peaks';
import { getCachedDecodedAudioBuffer, setCachedDecodedAudioBuffer } from '../../audio/fetch';
import { dawEngine } from '../engine';
import { wclapHost } from '../wclap';
import { getStemColor } from '../palette';
import {
  clips,
  interval,
  isBase,
  isFullSongTake,
  isLayerTake,
  isMasterTargetTake,
  layerTrackName,
  pending,
  preview,
  pruneStaleTakeLanes,
  retained,
} from '../takes';
import {
  DEFAULT_FX,
  extractProvenance,
  isRangeCoveredByIntervals,
  mergeIntervals,
  subtractInterval,
  type DAWClip,
  type DAWState,
  type DAWTrack,
} from '../types';
import { normalizeSectionEdits } from './sections';
import { syncActiveSynthVersion } from './synths';
import { consolidateCanonicalTracks, formatLayerDisplayName } from './tracks';
import type { HistoryRuntime } from './history';

const EDITING_AUDIO_PREFIX = '/api/editing/audio/';

function extractEditingAudioPath(url: string | undefined): string | null {
  if (!url || !url.includes(EDITING_AUDIO_PREFIX)) return null;
  try {
    const parsed = new URL(url, 'https://local.invalid');
    if (!parsed.pathname.startsWith(EDITING_AUDIO_PREFIX)) return null;
    const decodedRel = decodeURIComponent(parsed.pathname.slice(EDITING_AUDIO_PREFIX.length));
    return decodedRel ? `/${decodedRel}` : null;
  } catch (err) {
    console.warn('[takes] Failed to parse editing audio proxy URL:', err);
    return null;
  }
}

function extractCanonicalPathname(url: string | undefined): string | null {
  if (!url || url.includes(EDITING_AUDIO_PREFIX)) return null;
  if (!url.startsWith('https://') && !url.startsWith('http://')) return null;
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch (err) {
    console.warn('[takes] Failed to parse canonical audio URL:', err);
    return null;
  }
}

function isProxyToCanonicalUpgrade(fromUrl: string | undefined, toUrl: string | undefined): boolean {
  const proxyPath = extractEditingAudioPath(fromUrl);
  if (!proxyPath) return false;
  const canonicalPath = extractCanonicalPathname(toUrl);
  if (!canonicalPath) return false;
  return canonicalPath === proxyPath || canonicalPath.endsWith(proxyPath);
}

function areSameProxyEditingAudio(urlA: string | undefined, urlB: string | undefined): boolean {
  const pathA = extractEditingAudioPath(urlA);
  if (!pathA) return false;
  const pathB = extractEditingAudioPath(urlB);
  return pathB !== null && pathA === pathB;
}

function aliasAudioResourceCaches(fromUrl: string, toUrl: string): void {
  if (!fromUrl || !toUrl || fromUrl === toUrl) return;
  const existingBuf = getCachedDecodedAudioBuffer(fromUrl);
  if (existingBuf) {
    setCachedDecodedAudioBuffer(toUrl, existingBuf);
  }
  const existingPeaks = readPeaks(fromUrl);
  if (existingPeaks && !readPeaks(toUrl)) {
    seedResolvedPeaks(toUrl, {
      mins: Array.from(existingPeaks.mins),
      maxs: Array.from(existingPeaks.maxs),
      rms: Array.from(existingPeaks.rms),
      ...(existingPeaks.low ? { low: Array.from(existingPeaks.low) } : {}),
      ...(existingPeaks.mid ? { mid: Array.from(existingPeaks.mid) } : {}),
      ...(existingPeaks.high ? { high: Array.from(existingPeaks.high) } : {}),
      bins: existingPeaks.bins,
      duration: existingPeaks.duration,
    });
  }
}

function normalizeStemKey(raw: string): string {
  const lower = raw.trim().toLowerCase();
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < lower.length; i += 1) {
    const c = lower.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      if (!prevSpace && out.length > 0) {
        out += '_';
        prevSpace = true;
      }
    } else {
      out += lower[i];
      prevSpace = false;
    }
  }
  return out;
}

function resolveTrackStemKey(track: Pick<DAWTrack, 'stemType' | 'layerName' | 'name'>): string {
  if (typeof track.stemType === 'string' && track.stemType.trim()) {
    return normalizeStemKey(track.stemType);
  }
  if (typeof track.layerName === 'string' && track.layerName.trim()) {
    return normalizeStemKey(track.layerName);
  }
  return normalizeStemKey(track.name || 'stem');
}

export type TakesSlice = Pick<
  DAWState,
  | 'takes'
  | 'commits'
  | 'originals'
  | 'operations'
  | 'pendingTake'
  | 'setTakes'
  | 'upsertTake'
  | 'setCommits'
  | 'syncStems'
  | 'syncLayerTracks'
  | 'selectLaneVersion'
  | 'selectMasterVersion'
  | 'toggleTake'
  | 'moveTake'
  | 'toggleOriginal'
  | 'restoreSession'
>;

export function createTakesSlice(
  history: HistoryRuntime,
): StateCreator<DAWState, [], [], TakesSlice> {
  return (set, get) => ({
  takes: [],
  commits: [],
  originals: [],
  operations: [],
  pendingTake: null,

  setCommits: (commits) => set({ commits }),

  syncStems: (stems) => {
    if (!stems || stems.length === 0) return;
    const dur = get().duration > 0 ? get().duration : 60;
    const currentTracks = get().tracks;
    let masterTrack = currentTracks.find((t) => t.id === 'master') || currentTracks[0];

    const masterStem = stems.find(
      (s) => s.name?.toLowerCase() === 'master' || s.id.startsWith('stem-master') || s.id.startsWith('stm-master'),
    );
    if (masterStem && masterTrack) {
      const isMasterOrigUpgrade = isProxyToCanonicalUpgrade(masterTrack.originalUrl, masterStem.url);
      const isMasterOrigDowngrade = isProxyToCanonicalUpgrade(masterStem.url, masterTrack.originalUrl);
      if (isMasterOrigUpgrade && masterTrack.originalUrl && masterStem.url) {
        aliasAudioResourceCaches(masterTrack.originalUrl, masterStem.url);
      }
      masterTrack = {
        ...masterTrack,
        stemId: masterStem.id,
        hasOriginalStem: true,
        originalUrl: isMasterOrigDowngrade
          ? masterTrack.originalUrl
          : masterStem.url || masterTrack.originalUrl,
      };
    }
    if (
      masterStem &&
      masterTrack &&
      masterStem.url &&
      (!masterTrack.activeVersionTakeId || masterTrack.activeVersionTakeId === 'MST') &&
      masterTrack.clips[0]?.url !== masterStem.url
    ) {
      const existingMasterUrl = masterTrack.clips[0]?.url;
      const isMasterProxyUpgrade = isProxyToCanonicalUpgrade(existingMasterUrl, masterStem.url);
      const isMasterProxyDowngrade = isProxyToCanonicalUpgrade(masterStem.url, existingMasterUrl);
      if (isMasterProxyUpgrade && existingMasterUrl) {
        aliasAudioResourceCaches(existingMasterUrl, masterStem.url);
        const syncedMasterClips = masterTrack.clips.map((c, idx) => {
          const nextUrl = c.url === existingMasterUrl ? masterStem.url : c.url;
          const nextDur = idx === 0 && c.offset === 0 && Math.abs(c.duration - dur) > 0.5 ? dur : c.duration;
          if (nextUrl === c.url && nextDur === c.duration) return c;
          return { ...c, url: nextUrl, duration: nextDur };
        });
        masterTrack = { ...masterTrack, clips: syncedMasterClips };
        for (const clip of syncedMasterClips) {
          if (!clip.url) continue;
          const alreadyResident =
            clip.url === masterStem.url && dawEngine.clips
              ? dawEngine.clips.upgradeClipUrl('master', clip.id, existingMasterUrl, masterStem.url)
              : false;
          if (alreadyResident) {
            dawEngine.updateClipTransport('master', clip.id, clip.startTime, clip.offset, clip.duration);
          } else {
            void dawEngine.loadClip('master', clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
          }
        }
      } else if (!isMasterProxyDowngrade) {
        masterTrack = {
          ...masterTrack,
          clips: [
            {
              id: 'clip-master',
              name: 'Master Output',
              url: masterStem.url,
              startTime: 0,
              duration: dur,
              offset: 0,
            },
          ],
        };
        void dawEngine.loadClip('master', 'clip-master', masterStem.url, 0, 0, dur);
      }
    }

    const nonMasterStems = stems.filter(
      (s) => s.name?.toLowerCase() !== 'master' && !s.id.startsWith('stem-master') && !s.id.startsWith('stm-master'),
    );

    const standaloneDrumSynth = currentTracks.find((t) => t.type === 'sequencer');

    for (const stem of stems) {
      if (stem?.url && (stem as any).peaks) {
        seedResolvedPeaks(stem.url, (stem as any).peaks);
      }
    }

    const newStemTracks: DAWTrack[] = nonMasterStems.map((stem) => {
      const normName = normalizeStemKey(String(stem.name || 'stem'));
      const isDrumLane = normName.includes('drum');
      const existing = currentTracks.find(
        (t) =>
          t.id === stem.id ||
          t.id === `layer-${normName}` ||
          (t.id !== 'master' &&
            t.type === 'stem' &&
            resolveTrackStemKey(t) === normName),
      );
      const inheritedVersions = existing?.versions || (isDrumLane ? standaloneDrumSynth?.versions : undefined);
      const inheritedActiveVerId =
        existing?.activeVersionId || (isDrumLane ? standaloneDrumSynth?.activeVersionId : undefined);
      const inheritedVoices =
        existing?.sequencerVoices || (isDrumLane ? standaloneDrumSynth?.sequencerVoices : undefined);

      if (existing && existing.id === stem.id) {
        const isOriginalProxyUpgrade = isProxyToCanonicalUpgrade(existing.originalUrl, stem.url);
        const isOriginalProxyDowngrade = isProxyToCanonicalUpgrade(stem.url, existing.originalUrl);
        if (isOriginalProxyUpgrade && existing.originalUrl && stem.url) {
          aliasAudioResourceCaches(existing.originalUrl, stem.url);
        }
        const resolvedOriginalUrl = isOriginalProxyDowngrade ? existing.originalUrl : stem.url;
        const updatedBase: DAWTrack = {
          ...existing,
          layerName: normName,
          stemType: normName,
          hasOriginalStem: true,
          originalUrl: resolvedOriginalUrl,
          ...(inheritedVersions ? { versions: inheritedVersions } : {}),
          ...(inheritedActiveVerId ? { activeVersionId: inheritedActiveVerId } : {}),
          ...(inheritedVoices ? { sequencerVoices: inheritedVoices } : {}),
        };
        if ((existing.activeVersionTakeId && existing.activeVersionTakeId !== 'ORG') || existing.activeVersionId) {
          return updatedBase;
        }
        const existingUrl = existing.clips[0]?.url;
        const isProxyUpgrade = isProxyToCanonicalUpgrade(existingUrl, stem.url);
        const isProxyDowngrade = isProxyToCanonicalUpgrade(stem.url, existingUrl);
        const sameAudioResource =
          existingUrl === stem.url ||
          isProxyUpgrade ||
          isProxyDowngrade ||
          areSameProxyEditingAudio(existingUrl, stem.url);
        if (sameAudioResource) {
          if (isProxyUpgrade && existingUrl && stem.url) {
            aliasAudioResourceCaches(existingUrl, stem.url);
          }
          const syncedClips = existing.clips.map((c, idx) => {
            const nextUrl = isProxyUpgrade && stem.url && c.url === existingUrl ? stem.url : c.url;
            const nextDur = idx === 0 && c.offset === 0 && Math.abs(c.duration - dur) > 0.5 ? dur : c.duration;
            if (nextUrl === c.url && nextDur === c.duration) return c;
            return { ...c, url: nextUrl, duration: nextDur };
          });
          const upgradedResidentClips = new Set<string>();
          if (isProxyUpgrade && existingUrl && stem.url && dawEngine.clips) {
            for (const clip of syncedClips) {
              if (clip.url === stem.url) {
                const alreadyResident = dawEngine.clips.upgradeClipUrl(stem.id, clip.id, existingUrl, stem.url);
                if (alreadyResident) {
                  upgradedResidentClips.add(clip.id);
                }
              }
            }
          }
          if (!updatedBase.muted || updatedBase.solo) {
            for (const clip of syncedClips) {
              if (!clip.url) continue;
              if (upgradedResidentClips.has(clip.id)) {
                dawEngine.updateClipTransport(stem.id, clip.id, clip.startTime, clip.offset, clip.duration);
              } else {
                void dawEngine.loadClip(stem.id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
              }
            }
          }
          return {
            ...updatedBase,
            originalUrl: isProxyDowngrade ? existingUrl : updatedBase.originalUrl,
            clips: syncedClips,
          };
        }
        const nextClips = [
          {
            id: `clip-${stem.id}`,
            name: formatLayerDisplayName(normName),
            url: stem.url,
            startTime: 0,
            duration: dur,
            offset: 0,
          },
        ];
        if (stem.url && !(stem as any).peaks) {
          void extractBipolarPeaksFromUrl(stem.url, 512, 0, dur, 'normal').catch((err) =>
            console.warn('[takes] Stem peak extraction failed:', err),
          );
        }
        if (!updatedBase.muted || updatedBase.solo) {
          for (const clip of nextClips) {
            void dawEngine.loadClip(stem.id, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
          }
        } else {
          dawEngine.disposeTrack(stem.id);
        }
        return { ...updatedBase, clips: nextClips };
      }
      if (existing && existing.id !== stem.id) {
        dawEngine.disposeTrack(existing.id);
      }
      if (isDrumLane && standaloneDrumSynth) {
        dawEngine.disposeTrack(standaloneDrumSynth.id);
      }
      const color = getStemColor(normName);
      const displayName = formatLayerDisplayName(normName);
      const stemTrack: DAWTrack = {
        id: stem.id,
        name: displayName,
        layerName: normName,
        stemType: normName,
        type: 'stem',
        color,
        volume: typeof stem.volume === 'number' ? stem.volume : 1.0,
        pan: typeof stem.pan === 'number' ? stem.pan : 0,
        muted: Boolean(stem.is_muted),
        solo: Boolean(stem.is_solo),
        mixer: {
          volume: typeof stem.volume === 'number' ? stem.volume : 1.0,
          pan: typeof stem.pan === 'number' ? stem.pan : 0,
          muted: Boolean(stem.is_muted),
          solo: Boolean(stem.is_solo),
        },
        fx: structuredClone(DEFAULT_FX),
        hasOriginalStem: true,
        originalUrl: stem.url,
        activeVersionTakeId: inheritedActiveVerId || null,
        ...(inheritedVersions ? { versions: inheritedVersions } : {}),
        ...(inheritedActiveVerId ? { activeVersionId: inheritedActiveVerId } : {}),
        ...(inheritedVoices ? { sequencerVoices: inheritedVoices } : {}),
        clips: [
          {
            id: `clip-${stem.id}`,
            name: displayName,
            url: stem.url,
            startTime: 0,
            duration: dur,
            offset: 0,
          },
        ],
      };

      if (stem.url && !inheritedActiveVerId && (!stemTrack.muted || stemTrack.solo)) {
        void dawEngine.loadClip(stem.id, `clip-${stem.id}`, stem.url, 0, 0, dur);
      }

      return stemTrack;
    });

    const hasDrumStem = newStemTracks.some((t) => (t.layerName || '').includes('drum'));

    const updatedById = new Map<string, DAWTrack>();
    const updatedByLayer = new Map<string, DAWTrack>();
    for (const track of newStemTracks) {
      updatedById.set(track.id, track);
      if (track.layerName) updatedByLayer.set(track.layerName, track);
    }
    const consumed = new Set<string>();
    const orderedExisting: DAWTrack[] = [];
    for (const t of currentTracks) {
      if (t.id === 'master') continue;
      if (hasDrumStem && t.type === 'sequencer') continue;
      const byId = updatedById.get(t.id);
      if (byId) {
        if (!consumed.has(byId.id)) {
          orderedExisting.push(byId);
          consumed.add(byId.id);
        }
        continue;
      }
      const norm = t.id.startsWith('layer-')
        ? t.id.slice('layer-'.length)
        : t.type === 'stem' && !t.activeTakeId
          ? resolveTrackStemKey(t)
          : '';
      const byLayer = norm ? updatedByLayer.get(norm) : undefined;
      if (byLayer) {
        if (!consumed.has(byLayer.id)) {
          orderedExisting.push(byLayer);
          consumed.add(byLayer.id);
        }
        continue;
      }
      orderedExisting.push(t);
    }
    const appendedNew = newStemTracks.filter((t) => !consumed.has(t.id));
    const mergedTracks = masterTrack
      ? [masterTrack, ...orderedExisting, ...appendedNew]
      : [...orderedExisting, ...appendedNew];
    const resolvedMasterUrl = masterTrack?.originalUrl || masterStem?.url;
    history.runApplying(() => {
      set({
        tracks: mergedTracks,
        ...(resolvedMasterUrl ? { originalMasterUrl: resolvedMasterUrl } : {}),
      });
      get().syncLayerTracks();
    });
    if (nonMasterStems.length > 0) {
      void dawEngine.preloadStems();
    }
  },

  syncLayerTracks: (preferredTakeId) => {
    const state = get();
    const dur = state.duration > 0 ? state.duration : 60;
    const pendingLayerTakes = state.takes
      .filter((t) => pending(t) && isLayerTake(t))
      .sort((a, b) => a.take_number - b.take_number);

    const layerGroups = new Map<string, typeof pendingLayerTakes>();
    for (const tk of pendingLayerTakes) {
      const lName = layerTrackName(tk);
      const list = layerGroups.get(lName) || [];
      list.push(tk);
      layerGroups.set(lName, list);
    }

    let nextTracks = [...state.tracks];
    const clipsToLoad: { trackId: string; clips: DAWClip[]; disposeFirst?: boolean; mixer?: DAWTrack['mixer'] }[] = [];

    nextTracks = nextTracks.filter((t) => {
      if (t.id.startsWith('layer-') && t.hasOriginalStem === false && (!t.versions || t.versions.length === 0)) {
        const lName = t.layerName || t.id.slice('layer-'.length);
        if (!layerGroups.has(lName)) {
          dawEngine.disposeTrack(t.id);
          return false;
        }
      }
      return true;
    });

    nextTracks = nextTracks.map((t) => {
      if (t.id === 'master' || t.id === t.activeTakeId || t.type !== 'stem') return t;
      const lName = resolveTrackStemKey(t);
      if (!layerGroups.has(lName) && t.activeVersionTakeId && !t.activeVersionId) {
        const baseUrl = t.originalUrl || t.clips[0]?.url;
        const baseClip: DAWClip = {
          id: `clip-${t.id}`,
          name: t.name,
          url: baseUrl || '',
          startTime: 0,
          duration: dur,
          offset: 0,
        };
        if (baseUrl && t.clips[0]?.url !== baseUrl) {
          clipsToLoad.push({ trackId: t.id, clips: [baseClip], disposeFirst: true, mixer: t.mixer });
        }
        return {
          ...t,
          activeVersionTakeId: null,
          clips: baseUrl ? [baseClip] : t.clips,
        };
      }
      return t;
    });

    for (const [lName, groupTakes] of layerGroups.entries()) {
      const matchIdx = nextTracks.findIndex(
        (t) =>
          t.id !== 'master' &&
          t.id !== t.activeTakeId &&
          t.type === 'stem' &&
          (resolveTrackStemKey(t) === lName || t.id === `layer-${lName}`),
      );

      const preferred = preferredTakeId ? groupTakes.find((tk) => tk.id === preferredTakeId) : undefined;

      if (matchIdx >= 0) {
        const existing = nextTracks[matchIdx];
        if (existing.activeVersionId && !preferred) {
          continue;
        }
        const hasOrg = existing.hasOriginalStem !== false && !existing.id.startsWith('layer-');
        const originalUrl = existing.originalUrl || (hasOrg ? existing.clips[0]?.url : undefined);
        let nextVersionId = existing.activeVersionTakeId;
        if (preferred) {
          nextVersionId = preferred.id;
        } else if (nextVersionId === 'ORG' && hasOrg) {
          nextVersionId = 'ORG';
        } else if (!nextVersionId || !groupTakes.some((tk) => tk.id === nextVersionId)) {
          nextVersionId = groupTakes[groupTakes.length - 1].id;
        }

        if (nextVersionId === 'ORG' && originalUrl) {
          const orgClip: DAWClip = {
            id: `clip-${existing.id}`,
            name: existing.name,
            url: originalUrl,
            startTime: 0,
            duration: dur,
            offset: 0,
          };
          const urlChanged = existing.clips.length !== 1 || existing.clips[0]?.url !== originalUrl;
          nextTracks[matchIdx] = {
            ...existing,
            layerName: lName,
            stemType: lName,
            hasOriginalStem: hasOrg,
            originalUrl,
            activeVersionId: undefined,
            activeVersionTakeId: 'ORG',
            clips: urlChanged ? [orgClip] : existing.clips,
          };
          if (urlChanged) {
            clipsToLoad.push({ trackId: existing.id, clips: [orgClip], disposeFirst: true, mixer: existing.mixer });
          }
        } else {
          const activeTake = groupTakes.find((tk) => tk.id === nextVersionId) || groupTakes[groupTakes.length - 1];
          const targetClips = clips(activeTake, dur);
          const urlChanged = existing.clips[0]?.url !== activeTake.url || existing.clips.length !== targetClips.length;
          const nextMuted = preferred ? false : existing.muted;
          const nextMixer = existing.mixer
            ? { ...existing.mixer, muted: nextMuted }
            : { volume: existing.volume, pan: existing.pan, muted: nextMuted, solo: existing.solo };
          nextTracks[matchIdx] = {
            ...existing,
            layerName: lName,
            stemType: lName,
            hasOriginalStem: hasOrg,
            originalUrl,
            activeVersionId: undefined,
            activeVersionTakeId: activeTake.id,
            muted: nextMuted,
            mixer: nextMixer,
            clips: urlChanged ? targetClips : existing.clips,
          };
          if (urlChanged) {
            clipsToLoad.push({ trackId: existing.id, clips: targetClips, disposeFirst: true, mixer: nextMixer });
          }
        }
      } else {
        const activeTake = preferred || groupTakes[groupTakes.length - 1];
        const trackId = `layer-${lName}`;
        const displayName = formatLayerDisplayName(lName);
        const targetClips = clips(activeTake, dur);
        const newLane: DAWTrack = {
          id: trackId,
          name: displayName,
          layerName: lName,
          stemType: lName,
          type: 'stem',
          color: getStemColor(lName),
          volume: 1.0,
          pan: 0,
          muted: false,
          solo: false,
          mixer: { volume: 1.0, pan: 0, muted: false, solo: false },
          fx: structuredClone(DEFAULT_FX),
          clips: targetClips,
          hasOriginalStem: false,
          activeVersionTakeId: activeTake.id,
        };
        nextTracks.push(newLane);
        clipsToLoad.push({ trackId, clips: targetClips, disposeFirst: false, mixer: newLane.mixer });
      }
    }

    const masterRemixTakes = state.takes
      .filter((t) => pending(t) && isFullSongTake(t))
      .sort((a, b) => a.take_number - b.take_number);
    const masterIdx = nextTracks.findIndex((t) => t.id === 'master');
    if (masterIdx >= 0) {
      const mTrack = nextTracks[masterIdx];
      const baseMasterUrl = mTrack.originalUrl || state.originalMasterUrl || mTrack.clips[0]?.url;
      if (masterRemixTakes.length > 0) {
        const preferredMaster = preferredTakeId
          ? masterRemixTakes.find((tk) => tk.id === preferredTakeId && tk.task === 'remix')
          : undefined;
        let nextMasterVer = mTrack.activeVersionTakeId;
        if (preferredMaster) {
          nextMasterVer = preferredMaster.id;
        } else if (
          nextMasterVer !== 'MST' &&
          (!nextMasterVer || !masterRemixTakes.some((tk) => tk.id === nextMasterVer))
        ) {
          nextMasterVer =
            [...masterRemixTakes].reverse().find((tk) => tk.task === 'remix')?.id ?? 'MST';
        }
        const selectedRemix =
          nextMasterVer && nextMasterVer !== 'MST'
            ? masterRemixTakes.find((tk) => tk.id === nextMasterVer)
            : undefined;
        const targetUrl = selectedRemix ? selectedRemix.url : baseMasterUrl;
        const urlChanged = Boolean(targetUrl && mTrack.clips[0]?.url !== targetUrl);
        const masterClip: DAWClip = {
          id: 'clip-master',
          name: selectedRemix ? `${mTrack.name} (#TK${selectedRemix.take_number})` : (state.songTitle || 'Master Output'),
          url: targetUrl || '',
          startTime: 0,
          duration: dur,
          offset: 0,
        };
        nextTracks[masterIdx] = {
          ...mTrack,
          hasOriginalStem: true,
          originalUrl: baseMasterUrl,
          activeVersionTakeId: selectedRemix ? selectedRemix.id : 'MST',
          clips: urlChanged && targetUrl ? [masterClip] : mTrack.clips,
        };
        if (urlChanged && targetUrl) {
          clipsToLoad.push({ trackId: 'master', clips: [masterClip], disposeFirst: false, mixer: mTrack.mixer });
        }
      } else if (mTrack.activeVersionTakeId) {
        const urlChanged = Boolean(baseMasterUrl && mTrack.clips[0]?.url !== baseMasterUrl);
        const masterClip: DAWClip = {
          id: 'clip-master',
          name: state.songTitle || 'Master Output',
          url: baseMasterUrl || '',
          startTime: 0,
          duration: dur,
          offset: 0,
        };
        nextTracks[masterIdx] = {
          ...mTrack,
          originalUrl: baseMasterUrl,
          activeVersionTakeId: null,
          clips: urlChanged && baseMasterUrl ? [masterClip] : mTrack.clips,
        };
        if (urlChanged && baseMasterUrl) {
          clipsToLoad.push({ trackId: 'master', clips: [masterClip], disposeFirst: false, mixer: mTrack.mixer });
        }
      }
    }

    set({ tracks: nextTracks });
    for (const item of clipsToLoad) {
      if (item.disposeFirst && item.trackId !== 'master') {
        dawEngine.clearTrackSources(item.trackId);
      }
      for (const clip of item.clips) {
        if (clip.url) {
          void dawEngine.loadClip(item.trackId, clip.id, clip.url, clip.startTime, clip.offset, clip.duration);
        }
      }
      const currentTrack = get().tracks.find((t) => t.id === item.trackId);
      if (currentTrack?.fx) {
        dawEngine.updateTrackFx(item.trackId, currentTrack.fx);
      }
      if (item.mixer) {
        dawEngine.updateTrackMixer(item.trackId, item.mixer as any);
      }
    }
  },

  selectLaneVersion: async (trackId, versionId) => {
    const state = get();
    const rawTrack = state.tracks.find((t) => t.id === trackId);
    if (!rawTrack) return;
    const track = syncActiveSynthVersion(rawTrack);
    const dur = state.duration > 0 ? state.duration : 60;
    const isOrg = versionId === 'ORG' || versionId === null;

    let nextClips: DAWClip[];
    let nextVersionTakeId: string;
    let nextMixer = track.mixer;
    let nextMuted = track.muted;

    if (isOrg) {
      const baseUrl = track.originalUrl || track.clips[0]?.url;
      if (!baseUrl) return;
      nextClips = [{ id: `clip-${track.id}`, name: track.name, url: baseUrl, startTime: 0, duration: dur, offset: 0 }];
      nextVersionTakeId = 'ORG';
    } else {
      const take = state.takes.find((tk) => tk.id === versionId);
      if (!take) return;
      nextClips = clips(take, dur);
      nextVersionTakeId = take.id;
      nextMuted = false;
      nextMixer = track.mixer
        ? { ...track.mixer, muted: false }
        : { volume: track.volume, pan: track.pan, muted: false, solo: track.solo };
    }

    dawEngine.clearTrackSources(track.id);
    set((s) => ({
      selectedTrackId: track.id,
      tracks: s.tracks.map((t) =>
        t.id === track.id
          ? {
              ...track,
              activeVersionId: undefined,
              activeVersionTakeId: nextVersionTakeId,
              muted: nextMuted,
              mixer: nextMixer,
              clips: nextClips,
            }
          : t,
      ),
    }));
    for (const part of nextClips) {
      await dawEngine.loadClip(track.id, part.id, part.url, part.startTime, part.offset, part.duration);
    }
    if (track.fx) dawEngine.updateTrackFx(track.id, track.fx);
    if (nextMixer) dawEngine.updateTrackMixer(track.id, nextMixer as any);
  },

  selectMasterVersion: async (versionId) => {
    const state = get();
    const masterTrack = state.tracks.find((t) => t.id === 'master');
    if (!masterTrack) return;
    const dur = state.duration > 0 ? state.duration : 60;
    const isBaseMaster = versionId === 'MST' || versionId === null;

    let targetUrl: string | undefined;
    let clipName: string;
    let nextVersionTakeId: string;

    if (isBaseMaster) {
      targetUrl = masterTrack.originalUrl || state.originalMasterUrl || undefined;
      clipName = state.songTitle || 'Master Output';
      nextVersionTakeId = 'MST';
    } else {
      const take = state.takes.find((tk) => tk.id === versionId);
      if (!take) return;
      targetUrl = take.url;
      clipName = `${state.songTitle || 'Master'} (#TK${take.take_number})`;
      nextVersionTakeId = take.id;
    }
    if (!targetUrl) return;

    const masterClip: DAWClip = {
      id: 'clip-master',
      name: clipName,
      url: targetUrl,
      startTime: 0,
      duration: dur,
      offset: 0,
    };
    dawEngine.clearTrackSources('master');
    set((s) => ({
      selectedTrackId: 'master',
      tracks: s.tracks.map((t) =>
        t.id === 'master' ? { ...t, activeVersionTakeId: nextVersionTakeId, clips: [masterClip] } : t,
      ),
    }));
    await dawEngine.loadClip('master', 'clip-master', targetUrl, 0, 0, dur);
    if (masterTrack.fx) dawEngine.updateTrackFx('master', masterTrack.fx);
    if (masterTrack.mixer) dawEngine.updateTrackMixer('master', masterTrack.mixer as any);
  },

  setTakes: (incomingTakes) => {
    const state = get();
    const localPastes = state.takes.filter(
      (t) => t.id.startsWith('paste-') && !incomingTakes.some((s) => s.id === t.id),
    );
    const takes = [...incomingTakes, ...localPastes];
    for (const tk of takes) {
      if (tk?.url && (tk as any).peaks) {
        seedResolvedPeaks(tk.url, (tk as any).peaks);
      }
    }
    const retainedTracks = retained(state.tracks, takes);
    for (const track of state.tracks) {
      if (!retainedTracks.includes(track)) dawEngine.disposeTrack(track.id);
    }
    const tracks = pruneStaleTakeLanes(retainedTracks, takes, state.duration);
    const provenance = extractProvenance(takes);
    const resolvedKeyScale = provenance.keyScale ?? state.keyScale;
    const resolvedStylePrompt = provenance.stylePrompt ?? state.stylePrompt;
    const resolvedLyrics = provenance.lyrics ?? state.lyrics;
    const resolvedAlignment = provenance.lyricsAlignment ?? state.lyricsAlignment ?? null;
    history.runApplying(() => {
      set({
        takes,
        tracks,
        ...(state.bpmSource !== 'user' && provenance.bpm ? { bpm: provenance.bpm, bpmSource: 'song' as const } : {}),
        ...(resolvedKeyScale ? { keyScale: String(resolvedKeyScale) } : {}),
        ...(resolvedStylePrompt ? { stylePrompt: String(resolvedStylePrompt) } : {}),
        ...(resolvedLyrics ? { lyrics: String(resolvedLyrics) } : {}),
        lyricsAlignment: resolvedAlignment,
      });
      get().syncLayerTracks();
    });
  },

  upsertTake: (take) => {
    if (take?.url && (take as any).peaks) {
      seedResolvedPeaks(take.url, (take as any).peaks);
    }
    set((state) => ({ takes: [...state.takes.filter((item) => item.id !== take.id), take] }));
    get().syncLayerTracks(take.id);
  },

  moveTake: async (takeId, shift) => {
    if (!Number.isFinite(shift) || get().pendingTake) return;
    const track = get().tracks.find((t) => t.id === takeId && t.activeTakeId === takeId);
    const take = get().takes.find((t) => t.id === takeId);
    if (!track || !take || !track.clips.length) return;
    const isReplacement = isMasterTargetTake(take) && ['edit', 'complete', 'remix'].includes(take.task);
    const wasOrgMuted = track.clips.some((clip) =>
      isRangeCoveredByIntervals(get().originals, clip.startTime, clip.startTime + clip.duration),
    );
    const shouldMoveOriginals = isReplacement || wasOrgMuted;
    const original = clips(take, get().duration);
    const starts = track.clips.map((clip, index) => clip.origin ?? original[index]?.startTime ?? clip.startTime);
    const moved = Math.max(shift, -Math.min(...starts));
    const next = track.clips.map((clip, index) => ({
      ...clip,
      origin: starts[index],
      startTime: Number((starts[index] + moved).toFixed(4)),
    }));
    const nextStart = Math.min(...next.map((clip) => clip.startTime));
    const nextEnd = Math.max(...next.map((clip) => clip.startTime + clip.duration));
    get().pushHistory();
    set((state) => {
      let nextOriginals = state.originals;
      if (shouldMoveOriginals) {
        for (const clip of track.clips) {
          nextOriginals = subtractInterval(nextOriginals, {
            start: clip.startTime,
            end: clip.startTime + clip.duration,
          });
        }
        nextOriginals = mergeIntervals([
          ...nextOriginals,
          ...next.map((clip) => ({ start: clip.startTime, end: clip.startTime + clip.duration })),
        ]);
      }
      const nextTakes = take.id.startsWith('paste-')
        ? state.takes.map((item) =>
            item.id === takeId
              ? {
                  ...item,
                  editing_start: nextStart,
                  editing_end: nextEnd,
                  provenance: {
                    ...item.provenance,
                    region: { start: nextStart, end: nextEnd },
                  },
                }
              : item,
          )
        : state.takes;
      return {
        takes: nextTakes,
        tracks: state.tracks.map((item) => (item.id === takeId ? { ...item, clips: next } : item)),
        originals: nextOriginals,
        selection: { start: nextStart, end: nextEnd },
      };
    });
    if (shouldMoveOriginals) dawEngine.syncOriginals();
    for (const clip of next) {
      dawEngine.updateClipTransport(takeId, clip.id, clip.startTime, clip.offset, clip.duration);
    }
  },

  toggleOriginal: (region) => {
    set((state) => ({
      originals: isRangeCoveredByIntervals(state.originals, region.start, region.end)
        ? subtractInterval(state.originals, region)
        : mergeIntervals([...state.originals, region]),
    }));
    dawEngine.syncOriginals();
  },

  toggleTake: async (takeId) => {
    const initial = get();
    const take = initial.takes.find((item) => item.id === takeId);
    if (!take) return;
    if (isLayerTake(take)) {
      const tName = layerTrackName(take) ?? 'other';
      const lane = initial.tracks.find(
        (track) =>
          track.id !== 'master' &&
          resolveTrackStemKey(track) === tName,
      );
      if (lane) await get().selectLaneVersion(lane.id, take.id);
      return;
    }
    if (isFullSongTake(take)) {
      await get().selectMasterVersion(take.id);
      return;
    }
    const mountedTrack = initial.tracks.find((track) => track.id === takeId && track.activeTakeId === takeId);
    if (initial.selectedTrackId === takeId) dawEngine.stopAuditionTake();
    if (mountedTrack) {
      get().removeTrack(mountedTrack.id);
      if (initial.selectedTrackId === takeId) {
        set({ selectedTrackId: 'master' });
      }
      return;
    }
    const lane =
      !isMasterTargetTake(take) && take.stem_id
        ? initial.tracks.find((track) => track.id === take.stem_id || track.stemId === take.stem_id)
        : initial.tracks.find((track) => track.id === 'master');
    if (lane && isBase(take, initial.tracks, initial.takes)) {
      get().updateTrackMixer(lane.id, { muted: !lane.muted, solo: false });
      return;
    }
    const { tracks, duration, originals } = get();
    const range = preview(take);
    const clip: DAWClip = {
      id: `clip-${take.id}`,
      name: `Take #${take.take_number}`,
      url: take.url,
      startTime: range.timelineStart,
      offset: range.start,
      duration: range.end === undefined ? (take.provenance?.outputDuration ?? duration) : range.end - range.start,
    };
    const track: DAWTrack = {
      id: take.id,
      activeTakeId: take.id,
      name: clip.name,
      type: 'sample',
      color: lane?.color ?? getStemColor('master'),
      volume: 1,
      pan: 0,
      muted: false,
      solo: false,
      mixer: { volume: 1, pan: 0, muted: false, solo: false },
      fx: structuredClone(DEFAULT_FX),
      clips: clips(take, duration),
    };
    const firstClip = track.clips[0];
    const isReplacement = isMasterTargetTake(take) && ['edit', 'complete', 'remix'].includes(take.task);
    const hasAudibleSiblingOverlay =
      isReplacement &&
      tracks.some(
        (existing) =>
          existing.id !== take.id &&
          existing.id === existing.activeTakeId &&
          !existing.muted &&
          !existing.mixer?.muted &&
          existing.mounted !== false &&
          existing.clips.some((part) =>
            track.clips.some(
              (c) => part.startTime < c.startTime + c.duration - 0.05 && part.startTime + part.duration > c.startTime + 0.05,
            ),
          ),
      );
    const shouldSilenceOrg = isReplacement && !hasAudibleSiblingOverlay;
    const nextOriginals = shouldSilenceOrg
      ? [
          ...originals,
          ...track.clips.map((part) => ({ start: part.startTime, end: part.startTime + part.duration })),
        ]
      : originals;
    set({
      tracks: [...tracks, track],
      originals: nextOriginals,
      selectedTrackId: 'master',
      selection: firstClip
        ? { start: firstClip.startTime, end: firstClip.startTime + firstClip.duration }
        : interval(take, duration),
    });
    if (shouldSilenceOrg) dawEngine.syncOriginals();
    try {
      for (const part of track.clips) {
        await dawEngine.loadClip(track.id, part.id, part.url, part.startTime, part.offset, part.duration);
      }
      dawEngine.updateTrackMixer(track.id, track.mixer as any);
      dawEngine.syncOriginals();
    } catch (error) {
      if (get().tracks.includes(track)) get().removeTrack(track.id);
      toast.error(error instanceof Error ? error.message : 'Could not load take');
    }
  },

  restoreSession: (commits, interactive = false) => {
    const snapshot = commits.find((commit) => Array.isArray(commit.timeline_snapshot?.tracks))?.timeline_snapshot;
    if (!snapshot) return;
    if (interactive) {
      get().pushHistory();
    }
    const saved = retained(snapshot.tracks as DAWTrack[], get().takes);
    const current = get().tracks;
    const merged = current.map((track) => {
      const restored = saved.find((item) => item.id === track.id);
      if (!restored) return track;
      const validRestoredClips =
        interactive && Array.isArray(restored.clips) && restored.clips.length > 0
          ? restored.clips
          : track.clips;
      return { ...restored, clips: validRestoredClips };
    });
    merged.push(...saved.filter((track) => !current.some((item) => item.id === track.id)));
    const tracks = consolidateCanonicalTracks(merged, true);
    const nextBpm = typeof snapshot.bpm === 'number' && snapshot.bpm > 0 ? snapshot.bpm : get().bpm;
    const restoredSectionEdits = normalizeSectionEdits((snapshot as any).sectionEdits, false);
    const snapAny = snapshot as Record<string, any>;
    const restoredAutomationLanes = Array.isArray(snapAny.automationLanes)
      ? structuredClone(snapAny.automationLanes)
      : undefined;
    const restoredModRoutes = Array.isArray(snapAny.modRoutes)
      ? structuredClone(snapAny.modRoutes)
      : undefined;
    const applyRestore = () => {
      set({
        tracks,
        originals: Array.isArray(snapshot.originals) ? (snapshot.originals as { start: number; end: number }[]) : [],
        bpm: nextBpm,
        sectionEdits: restoredSectionEdits,
        ...(restoredAutomationLanes ? { automationLanes: restoredAutomationLanes } : {}),
        ...(restoredModRoutes ? { modRoutes: restoredModRoutes } : {}),
      });
    };
    if (interactive) {
      applyRestore();
    } else {
      history.runApplying(applyRestore);
    }
    const hydratedState = get();
    dawEngine.syncAllTracks(tracks, nextBpm);
    for (const t of tracks) {
      dawEngine.clearAutomation(t.id);
    }
    for (const lane of hydratedState.automationLanes) {
      dawEngine.setAutomationLane(lane);
    }
    dawEngine.syncSectionEdits(restoredSectionEdits);
    dawEngine.syncModRoutes(hydratedState.modRoutes, tracks);
    dawEngine.applyTrackSculpt('master');
    void wclapHost.hydrateTracks(tracks, hydratedState.auxReturns, hydratedState.auxBuses);
  },
  });
}
