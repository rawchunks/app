import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  GitBranch,
  GitCommit,
  GitCompare,
  GitMerge,
  Headphones,
  Loader2,
  MessageSquarePlus,
  Mic,
  MicOff,
  Play,
  Plus,
  Radio,
  RotateCcw,
  Square,
  Trash2,
  Undo2,
  UserPlus,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import { editingClient, roomsClient, type UserSuggestion } from '@/lib/daw/client';
import {
  applySelectedHunks,
  computeAcousticBranchDiff,
  computeStateHunks,
  type AcousticDiffResult,
  type BranchHunk,
  type BranchHunkKind,
  type BranchRenderFn,
  type BranchStateSnapshot,
} from '@/lib/daw/doc/diff';
import { LiveOpusBus, type RoomPresence, type RoomRole, type TransportMode } from '@/lib/daw/doc/sync';
import { dawEngine } from '@/lib/daw/engine';
import { dspHost } from '@/lib/daw/host';
import { formatTimecode } from '@/lib/daw/snap';
import {
  dawDoc,
  hydrateStoreFromLoro,
  roomSync,
  syncStoreToLoro,
  useDawStore,
} from '@/lib/daw/store';
import type { Commit, DAWTrack, ReviewComment } from '@/lib/daw/types';
import { ensureMasterChainDevices } from '@/components/daw/toolbox/chain';

export interface BranchItem {
  id?: string;
  name: string;
  headId?: string | null;
  active?: boolean;
  updatedAt?: string;
}

export interface RoomMember {
  address: string;
  nickname?: string | null;
  avatar?: string | null;
  role: RoomRole;
}

export interface RoomPeer {
  id: string;
  address?: string;
  label?: string;
  role?: RoomRole;
  trackId?: string;
  playheadSec?: number;
}

export interface Props {
  isOpen: boolean;
  initialTab: 'versions' | 'live';
  songId: string;
  songTitle?: string;
  userAddress?: string | null;
  activeBranch: string;
  onBranchChange: (name: string) => void;
  onLiveStatusChange: (connected: boolean, peerCount: number) => void;
  onSaved: () => Promise<void>;
  onClose: () => void;
  /** Optional explicit comparison state (e.g. for direct diff inspection or tests). */
  compareStateOverride?: { label: string; state: BranchStateSnapshot } | null;
  /** Optional custom offline renderer for branch audio diffing. */
  renderBranchFn?: BranchRenderFn;
}

const SNAPSHOTS_PER_PAGE = 3;
const HUNKS_PER_PAGE = 4;
const MEMBERS_PER_PAGE = 4;
const COMMENTS_PER_PAGE = 3;

const HUNK_KIND_LABELS: Record<BranchHunkKind, string> = {
  track: 'Audio + Track',
  clip: 'Clip Edit',
  device: 'FX Chain',
  eq: 'EQ Curve',
  automation: 'Automation',
  spatial: '3D Space',
  master: 'Master Bus',
  tempo: 'Tempo & Grid',
  sculpt: 'Wave Sculpt',
  section: 'Section Edit',
};

function shortAddr(addr: string): string {
  const clean = addr.trim();
  if (clean.length < 14) return clean;
  return clean.startsWith('0x')
    ? `${clean.slice(0, 6)}…${clean.slice(-4)}`
    : `${clean.slice(0, 4)}…${clean.slice(-4)}`;
}

function isAsciiAlphaNum(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function initialsFor(label: string): string {
  let clean = label.trim();
  while (clean.startsWith('@')) clean = clean.slice(1);
  clean = clean.trim();
  if (!clean) return '?';
  if (clean.toLowerCase().startsWith('0x')) return clean.slice(2, 4).toUpperCase();
  const parts: string[] = [];
  let cur = '';
  for (const ch of clean) {
    if (ch === ' ' || ch === '\t' || ch === '_' || ch === '-') {
      if (cur) {
        parts.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

function trackShortCode(hunk: BranchHunk): string {
  if (hunk.kind === 'master' || hunk.kind === 'eq') return 'MST';
  if (hunk.kind === 'tempo') return 'BPM';
  const source = hunk.trackName || hunk.trackId || 'TRK';
  let out = '';
  for (const ch of source) {
    if (isAsciiAlphaNum(ch)) out += ch.toUpperCase();
    if (out.length >= 3) break;
  }
  return out || 'TRK';
}

function sanitizeBranchSlug(raw: string): string {
  const lower = raw.trim().toLowerCase();
  let out = '';
  for (const ch of lower) {
    out += isAsciiAlphaNum(ch) || ch === '-' || ch === '_' ? ch : '-';
  }
  return out;
}

const UserAvatar: React.FC<{ avatar?: string | null; label: string }> = ({ avatar, label }) => {
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    setBroken(false);
  }, [avatar]);
  if (avatar && !broken) {
    return (
      <span className="c1-user-avatar" aria-hidden="true">
        <img
          src={avatar}
          alt=""
          className="c1-user-avatar-img"
          loading="lazy"
          decoding="async"
          onError={() => setBroken(true)}
        />
      </span>
    );
  }
  return (
    <span className="c1-user-avatar c1-user-avatar-monogram" aria-hidden="true">
      {initialsFor(label)}
    </span>
  );
};

function parseBranches(raw: Record<string, unknown> | null, fallbackBranch: string): BranchItem[] {
  const list = Array.isArray(raw?.branches) ? raw.branches : [];
  const parsed: BranchItem[] = [];
  for (const entry of list) {
    if (typeof entry === 'string' && entry.trim()) {
      parsed.push({ name: entry.trim() });
    } else if (entry && typeof entry === 'object') {
      const obj = entry as Record<string, unknown>;
      const name = String(obj.name ?? obj.branch ?? '').trim();
      if (name) {
        parsed.push({
          id: typeof obj.id === 'string' ? obj.id : undefined,
          name,
          headId:
            typeof obj.head_snapshot_id === 'string'
              ? obj.head_snapshot_id
              : typeof obj.headId === 'string'
                ? obj.headId
                : typeof obj.head === 'string'
                  ? obj.head
                  : null,
          active: Boolean(obj.is_active || obj.active || obj.isCurrent),
          updatedAt:
            typeof obj.updated_at === 'string'
              ? obj.updated_at
              : typeof obj.updatedAt === 'string'
                ? obj.updatedAt
                : undefined,
        });
      }
    }
  }
  if (!parsed.some((b) => b.name === 'main')) {
    parsed.unshift({ name: 'main', active: fallbackBranch === 'main' });
  }
  return parsed;
}

function formatCommitTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function buildCurrentBranchSnapshot(branchId: string): BranchStateSnapshot {
  const st = useDawStore.getState();
  return {
    branchId,
    songId: st.songId,
    songTitle: st.songTitle,
    bpm: st.bpm,
    timeSignature: [...st.timeSignature] as [number, number],
    duration: st.duration,
    tracks: st.tracks.map((t) => ({
      ...t,
      clips: t.clips.map(({ buffer: _buf, ...clip }) => clip),
    })),
    automationLanes: structuredClone(st.automationLanes),
    auxReturns: structuredClone(st.auxReturns),
    auxBuses: { ...(st.auxBuses ?? {}) },
    vcaGroups: structuredClone(st.vcaGroups ?? []),
    tempoMap: structuredClone(st.tempoMap ?? []),
    meterMap: structuredClone(st.meterMap ?? []),
    markers: structuredClone(st.markers ?? []),
    modRoutes: structuredClone(st.modRoutes ?? []),
    modMacros: [...(st.modMacros ?? [0, 0, 0, 0])] as [number, number, number, number],
    modSources: structuredClone(st.modSources ?? []),
    globalModRoutes: structuredClone(st.globalModRoutes ?? []),
    originals: structuredClone(st.originals ?? {}),
    sectionEdits: structuredClone(st.sectionEdits ?? []),
    dimSolo: st.dimSolo,
    monoMaster: st.monoMaster,
    songScore: st.songScore ? structuredClone(st.songScore) : null,
  };
}

export function commitToBranchState(commit: Commit, branchId: string): BranchStateSnapshot | null {
  const raw = commit.timeline_snapshot as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object') return null;
  const tracks = Array.isArray(raw.tracks) ? (raw.tracks as DAWTrack[]) : [];
  return {
    branchId,
    songId: commit.song_id,
    bpm: typeof raw.bpm === 'number' ? raw.bpm : undefined,
    duration: typeof raw.duration === 'number' ? raw.duration : undefined,
    ...(Array.isArray(raw.timeSignature) && raw.timeSignature.length === 2
      ? { timeSignature: raw.timeSignature as [number, number] }
      : {}),
    tracks,
    ...(Array.isArray(raw.automationLanes)
      ? { automationLanes: raw.automationLanes as BranchStateSnapshot['automationLanes'] }
      : {}),
    ...(raw.auxReturns && typeof raw.auxReturns === 'object'
      ? { auxReturns: raw.auxReturns as BranchStateSnapshot['auxReturns'] }
      : {}),
    ...(raw.auxBuses && typeof raw.auxBuses === 'object'
      ? { auxBuses: raw.auxBuses as BranchStateSnapshot['auxBuses'] }
      : {}),
    ...(Array.isArray(raw.vcaGroups)
      ? { vcaGroups: raw.vcaGroups as BranchStateSnapshot['vcaGroups'] }
      : {}),
    ...(Array.isArray(raw.tempoMap)
      ? { tempoMap: raw.tempoMap as BranchStateSnapshot['tempoMap'] }
      : {}),
    ...(Array.isArray(raw.meterMap)
      ? { meterMap: raw.meterMap as BranchStateSnapshot['meterMap'] }
      : {}),
    ...(Array.isArray(raw.markers)
      ? { markers: raw.markers as BranchStateSnapshot['markers'] }
      : {}),
    ...(Array.isArray(raw.modRoutes)
      ? { modRoutes: raw.modRoutes as BranchStateSnapshot['modRoutes'] }
      : {}),
    ...(Array.isArray(raw.modMacros) && raw.modMacros.length === 4
      ? { modMacros: raw.modMacros as BranchStateSnapshot['modMacros'] }
      : {}),
    ...(Array.isArray(raw.modSources)
      ? { modSources: raw.modSources as BranchStateSnapshot['modSources'] }
      : {}),
    ...(Array.isArray(raw.globalModRoutes)
      ? { globalModRoutes: raw.globalModRoutes as BranchStateSnapshot['globalModRoutes'] }
      : {}),
    ...(raw.originals && typeof raw.originals === 'object'
      ? { originals: raw.originals as BranchStateSnapshot['originals'] }
      : {}),
    ...(Array.isArray(raw.sectionEdits)
      ? { sectionEdits: raw.sectionEdits as BranchStateSnapshot['sectionEdits'] }
      : {}),
    ...(typeof raw.dimSolo === 'boolean' ? { dimSolo: raw.dimSolo } : {}),
    ...(typeof raw.monoMaster === 'boolean' ? { monoMaster: raw.monoMaster } : {}),
    ...(raw.songScore && typeof raw.songScore === 'object'
      ? { songScore: raw.songScore as BranchStateSnapshot['songScore'] }
      : {}),
  };
}

function extractSwitchSnapshotPayload(res: Record<string, unknown> | null): {
  loroB64: string | null;
  state: Record<string, unknown> | null;
} {
  if (!res || typeof res !== 'object') return { loroB64: null, state: null };
  const head =
    res.headSnapshot && typeof res.headSnapshot === 'object'
      ? (res.headSnapshot as Record<string, unknown>)
      : res.snapshot && typeof res.snapshot === 'object'
        ? (res.snapshot as Record<string, unknown>)
        : null;
  const loroB64 =
    typeof head?.loro_snapshot_b64 === 'string' && head.loro_snapshot_b64.trim()
      ? head.loro_snapshot_b64.trim()
      : typeof head?.loroSnapshotB64 === 'string' && head.loroSnapshotB64.trim()
        ? head.loroSnapshotB64.trim()
        : null;
  const headState =
    head?.state && typeof head.state === 'object' ? (head.state as Record<string, unknown>) : null;
  const wipState =
    res.wip && typeof res.wip === 'object' ? (res.wip as Record<string, unknown>) : null;
  return { loroB64, state: headState ?? wipState };
}

function formatDbReadout(val: number): string {
  if (!Number.isFinite(val)) return '0.0 dB';
  if (val <= -100) return '-∞ dB';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(1)} dB`;
}

function formatLufsReadout(val: number): string {
  if (!Number.isFinite(val)) return '0.0 LUFS';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(1)} LUFS`;
}

export const Branch: React.FC<Props> = ({
  isOpen,
  initialTab,
  songId,
  userAddress,
  activeBranch,
  onBranchChange,
  onLiveStatusChange,
  onSaved,
  onClose,
  compareStateOverride = null,
  renderBranchFn,
}) => {
  const commits = useDawStore((s) => s.commits);
  const tracks = useDawStore((s) => s.tracks);
  const selectedTrackId = useDawStore((s) => s.selectedTrackId);
  const playhead = useDawStore((s) => s.playhead);
  const setPlayhead = useDawStore((s) => s.setPlayhead);
  const bpm = useDawStore((s) => s.bpm);
  const duration = useDawStore((s) => s.duration);
  const automationLanes = useDawStore((s) => s.automationLanes);
  const modRoutes = useDawStore((s) => s.modRoutes);
  const auxReturns = useDawStore((s) => s.auxReturns);
  const dimSolo = useDawStore((s) => s.dimSolo);
  const monoMaster = useDawStore((s) => s.monoMaster);
  const auxBuses = useDawStore((s) => s.auxBuses);
  const tempoMap = useDawStore((s) => s.tempoMap);
  const meterMap = useDawStore((s) => s.meterMap);
  const markers = useDawStore((s) => s.markers);
  const vcaGroups = useDawStore((s) => s.vcaGroups);
  const modMacros = useDawStore((s) => s.modMacros);
  const modSources = useDawStore((s) => s.modSources);
  const globalModRoutes = useDawStore((s) => s.globalModRoutes);
  const canRevertLast = useDawStore((s) => s.past.length > 0);
  const revertLastChange = useDawStore((s) => s.revertLastChange);
  const revertAllChanges = useDawStore((s) => s.revertAllChanges);

  const [tab, setTab] = useState<'versions' | 'live'>(initialTab);
  const [mobileSubTab, setMobileSubTab] = useState<'branches' | 'diff' | 'history'>('branches');
  const [branches, setBranches] = useState<BranchItem[]>([{ name: 'main', active: true }]);
  const [dagSnapshots, setDagSnapshots] = useState<Commit[]>([]);
  const [branchStates, setBranchStates] = useState<Record<string, BranchStateSnapshot>>({});
  const [newBranchName, setNewBranchName] = useState('');
  const [snapshotNote, setSnapshotNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [snapPage, setSnapPage] = useState(0);

  // Audio Diff & Cherry-Pick Merge state
  const [compareTarget, setCompareTarget] = useState<string>('');
  const [diffResult, setDiffResult] = useState<AcousticDiffResult | null>(null);
  const [diffHunks, setDiffHunks] = useState<BranchHunk[]>([]);
  const [selectedHunkIds, setSelectedHunkIds] = useState<Set<string>>(() => new Set());
  const [diffBusy, setDiffBusy] = useState(false);
  const [hunkPage, setHunkPage] = useState(0);
  const [auditionMode, setAuditionMode] = useState<'A' | 'B' | 'delta'>('delta');
  const [auditionPlaying, setAuditionPlaying] = useState(false);
  const diffCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const auditionCtxRef = useRef<AudioContext | null>(null);
  const auditionSourceRef = useRef<AudioBufferSourceNode | null>(null);

  // Live room state (driven by RoomSync — ZERO 4s HTTP polling!)
  const [connected, setConnected] = useState(() => roomSync.isConnected());
  const [transportMode, setTransportMode] = useState<TransportMode>(() => roomSync.getTransportMode());
  const [roomId, setRoomId] = useState<string | null>(() => roomSync.getSongId());
  const [roomRole, setRoomRole] = useState<RoomRole | null>(() =>
    roomSync.isConnected() ? roomSync.getRole() : null,
  );
  const [revokedNotice, setRevokedNotice] = useState<string | null>(null);
  const [members, setMembers] = useState<RoomMember[]>([]);
  const [peers, setPeers] = useState<RoomPeer[]>([]);
  const [inviteAddress, setInviteAddress] = useState('');
  const [inviteRole, setInviteRole] = useState<'editor' | 'viewer'>('editor');
  const [selectedInvite, setSelectedInvite] = useState<UserSuggestion | null>(null);
  const [suggestions, setSuggestions] = useState<UserSuggestion[]>([]);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [searchingUsers, setSearchingUsers] = useState(false);
  const [activeSuggestionIdx, setActiveSuggestionIdx] = useState(-1);
  const [memberPage, setMemberPage] = useState(0);
  const inviteFormRef = useRef<HTMLDivElement>(null);
  const inviteInputRef = useRef<HTMLInputElement>(null);
  const inviteListboxId = useId();

  // Live Audio Bus (Opus), Talkback & Timecode-Pinned Review Comments
  const [opusPublishing, setOpusPublishing] = useState(false);
  const [opusMonitoring, setOpusMonitoring] = useState(false);
  const [talkbackOn, setTalkbackOn] = useState(false);
  const [reviewComments, setReviewComments] = useState<ReviewComment[]>(
    () => dawDoc.extractProjectState()?.reviewComments ?? [],
  );
  const [commentText, setCommentText] = useState('');
  const [commentPage, setCommentPage] = useState(0);
  const opusBusRef = useRef<LiveOpusBus | null>(null);
  const opusCaptureUnsubRef = useRef<(() => void) | null>(null);
  const opusMonitorCtxRef = useRef<AudioContext | null>(null);
  const talkbackStreamRef = useRef<MediaStream | null>(null);
  const talkbackCtxRef = useRef<AudioContext | null>(null);
  const talkbackSrcRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const talkbackAnalyserRef = useRef<AnalyserNode | null>(null);
  const talkbackGainRef = useRef<GainNode | null>(null);
  const talkbackRafRef = useRef<number>(0);
  const opusSupported = LiveOpusBus.isSupported();

  useEffect(() => {
    if (isOpen) {
      setTab(initialTab);
    }
  }, [isOpen, initialTab]);

  // Subscribe reactively to RoomSync status, peer presence, and revocation events
  useEffect(() => {
    const syncPresenceList = (list: RoomPresence[]) => {
      const normalized: RoomPeer[] = list.map((p) => ({
        id: p.peer,
        address: p.userAddress,
        label: p.label,
        role: p.role,
        trackId: p.selectedTrackId,
        playheadSec: p.playheadSec,
      }));
      setPeers(normalized);
      const isConn = roomSync.isConnected();
      onLiveStatusChange(isConn, isConn ? Math.max(1, normalized.length + 1) : 0);
    };

    const unsubStatus = roomSync.onStatus((evt) => {
      const isConn = evt.status === 'connected';
      setConnected(isConn);
      setTransportMode(evt.transport);
      setRoomRole(isConn ? evt.role : null);
      if (evt.status === 'connected') {
        setRevokedNotice(null);
      }
      onLiveStatusChange(isConn, isConn ? Math.max(1, roomSync.getPresence().length + 1) : 0);
    });

    const unsubPresence = roomSync.onPresence(syncPresenceList);

    const unsubRevoked = roomSync.onRevoked((reason) => {
      setConnected(false);
      setTransportMode('disconnected');
      setRoomRole(null);
      setRoomId(null);
      setRevokedNotice(reason || 'Your access to this live session was revoked');
      onLiveStatusChange(false, 0);
      toast.error(reason || 'Live session access revoked');
    });

    return () => {
      unsubStatus();
      unsubPresence();
      unsubRevoked();
    };
  }, [onLiveStatusChange]);

  const stopAudition = useCallback(() => {
    try {
      auditionSourceRef.current?.stop();
    } catch (err) {
      console.warn('[Branch] Audition source stop warning:', err);
    }
    auditionSourceRef.current = null;
    setAuditionPlaying(false);
  }, []);

  const stopLiveAudioBus = useCallback(() => {
    opusCaptureUnsubRef.current?.();
    opusCaptureUnsubRef.current = null;
    try {
      dspHost.setCaptureActive(false);
    } catch (err) {
      console.warn('[Branch] Capture teardown warning:', err);
    }
    if (opusBusRef.current) {
      opusBusRef.current.stop();
      opusBusRef.current = null;
    }
    if (opusMonitorCtxRef.current) {
      void opusMonitorCtxRef.current.close().catch((err) => {
        console.warn('[Branch] Live monitor context close warning:', err);
      });
      opusMonitorCtxRef.current = null;
    }
    setOpusPublishing(false);
    setOpusMonitoring(false);
  }, []);

  useEffect(() => {
    if (!isOpen) stopAudition();
  }, [isOpen, stopAudition]);

  const talkbackOnRef = useRef(talkbackOn);
  talkbackOnRef.current = talkbackOn;

  const stopTalkbackHardware = useCallback(() => {
    if (talkbackRafRef.current && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(talkbackRafRef.current);
      talkbackRafRef.current = 0;
    }
    try {
      talkbackSrcRef.current?.disconnect();
    } catch {
      // ignore disconnect error
    }
    try {
      talkbackAnalyserRef.current?.disconnect();
    } catch {
      // ignore disconnect error
    }
    try {
      talkbackGainRef.current?.disconnect();
    } catch {
      // ignore disconnect error
    }
    talkbackSrcRef.current = null;
    talkbackAnalyserRef.current = null;
    talkbackGainRef.current = null;
    if (talkbackStreamRef.current) {
      for (const tr of talkbackStreamRef.current.getTracks()) {
        tr.stop();
      }
      talkbackStreamRef.current = null;
    }
    if (talkbackCtxRef.current && talkbackCtxRef.current !== dspHost.getAudioContext()) {
      void talkbackCtxRef.current.close().catch(() => {});
    }
    talkbackCtxRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      stopAudition();
      stopLiveAudioBus();
      stopTalkbackHardware();
      if (talkbackOnRef.current) {
        dawEngine.setMonitorTalkbackDim(false);
      }
      if (auditionCtxRef.current) {
        void auditionCtxRef.current.close().catch((err) => {
          console.warn('[Branch] Audition context close warning:', err);
        });
        auditionCtxRef.current = null;
      }
    };
  }, [stopAudition, stopLiveAudioBus, stopTalkbackHardware]);

  useEffect(() => {
    if (!isOpen) return;
    setReviewComments(dawDoc.extractProjectState()?.reviewComments ?? []);
    const unsubRemote = dawDoc.subscribeRemoteUpdates(() => {
      setReviewComments(dawDoc.extractProjectState()?.reviewComments ?? []);
    });
    return () => {
      unsubRemote();
    };
  }, [isOpen]);

  // Load branches + snapshots when Versions tab opens
  const refreshDag = useCallback(async () => {
    if (!songId) return;
    try {
      const brRes = await editingClient.dagBranches(songId);
      const list = parseBranches(brRes, activeBranch);
      setBranches(list);
      const rawActive = brRes?.activeBranch;
      const current =
        rawActive &&
        typeof rawActive === 'object' &&
        typeof (rawActive as Record<string, unknown>).name === 'string'
          ? String((rawActive as Record<string, unknown>).name)
          : typeof rawActive === 'string'
            ? rawActive
            : list.find((b) => b.active)?.name;
      if (current) onBranchChange(current);

      const rawSnaps = Array.isArray(brRes?.snapshots) ? brRes.snapshots : [];
      const normalized: Commit[] = rawSnaps
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => {
          const snapState =
            item.state && typeof item.state === 'object'
              ? item.state
              : item.snapshot && typeof item.snapshot === 'object'
                ? item.snapshot
                : undefined;
          return {
            id: String(item.id ?? item.hash ?? crypto.randomUUID()),
            song_id: songId,
            user_address: String(item.author ?? item.user_address ?? item.userAddress ?? userAddress ?? ''),
            parent_commit_id:
              typeof item.parent_id === 'string'
                ? item.parent_id
                : typeof item.parentId === 'string'
                  ? item.parentId
                  : null,
            message: String(item.message ?? item.label ?? 'Snapshot'),
            created_at: String(item.created_at ?? item.createdAt ?? new Date().toISOString()),
            timeline_snapshot: snapState as Commit['timeline_snapshot'],
          };
        });
      setDagSnapshots(normalized);
    } catch (err) {
      console.warn('[Branch] Failed to refresh remote branches:', err);
    }
  }, [songId, activeBranch, userAddress, onBranchChange]);

  const refreshMembers = useCallback(async () => {
    if (!songId || !userAddress) return;
    try {
      const memRes = await roomsClient.listMembers(songId);
      const fetchedRole = memRes?.role;
      if (fetchedRole === 'owner' || fetchedRole === 'editor' || fetchedRole === 'viewer') {
        setRoomRole((prev) => prev ?? fetchedRole);
      }
      const raw = Array.isArray(memRes?.members) ? memRes.members : [];
      setMembers(
        raw
          .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
          .map((m) => ({
            address: String(m.user_address ?? m.userAddress ?? m.address ?? ''),
            nickname: typeof m.nickname === 'string' && m.nickname.trim() ? m.nickname.trim() : null,
            avatar: typeof m.avatar === 'string' && m.avatar.trim() ? m.avatar.trim() : null,
            role: (m.role === 'owner' || m.role === 'viewer' ? m.role : 'editor') as RoomRole,
          }))
          .filter((m) => Boolean(m.address)),
      );
    } catch (err) {
      console.warn('[Branch] Failed to refresh room members:', err);
    }
  }, [songId, userAddress]);

  useEffect(() => {
    if (!isOpen) return;
    if (tab === 'versions') void refreshDag();
    if (tab === 'live') void refreshMembers();
  }, [isOpen, tab, refreshDag, refreshMembers]);

  const allSnapshots = useMemo(() => {
    const map = new Map<string, Commit>();
    for (const c of commits) map.set(c.id, c);
    for (const c of dagSnapshots) {
      if (!map.has(c.id)) map.set(c.id, c);
    }
    return Array.from(map.values()).sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
    );
  }, [commits, dagSnapshots]);

  // Build available comparison targets (override, other branches, or saved snapshots)
  const compareCandidates = useMemo(() => {
    const items: Array<{ id: string; label: string; state: BranchStateSnapshot }> = [];
    if (compareStateOverride) {
      items.push({
        id: `override:${compareStateOverride.label}`,
        label: compareStateOverride.label,
        state: compareStateOverride.state,
      });
    }
    for (const [brName, state] of Object.entries(branchStates)) {
      if (brName !== activeBranch) {
        items.push({ id: `branch:${brName}`, label: brName, state });
      }
    }
    for (const snap of allSnapshots) {
      const state = commitToBranchState(snap, snap.message || snap.id);
      if (state) {
        items.push({
          id: `snap:${snap.id}`,
          label: snap.message || 'Saved Snapshot',
          state,
        });
      }
    }
    return items;
  }, [compareStateOverride, branchStates, activeBranch, allSnapshots]);

  const effectiveCompare = useMemo(() => {
    if (compareCandidates.length === 0) return null;
    return compareCandidates.find((c) => c.id === compareTarget) ?? compareCandidates[0];
  }, [compareCandidates, compareTarget]);

  // Current active branch snapshot derived live from store (canonical master.devices)
  const currentBranchState = useMemo<BranchStateSnapshot>(() => ({
    branchId: activeBranch,
    songId,
    bpm,
    duration,
    tracks: tracks.map((t) => ({
      ...t,
      clips: t.clips.map(({ buffer: _buf, ...clip }) => clip),
    })),
    automationLanes,
    modRoutes,
    auxReturns,
    auxBuses,
    tempoMap,
    meterMap,
    markers,
    vcaGroups,
    modMacros,
    modSources,
    globalModRoutes,
    dimSolo,
    monoMaster,
  }), [activeBranch, songId, bpm, duration, tracks, automationLanes, modRoutes, auxReturns, auxBuses, tempoMap, meterMap, markers, vcaGroups, modMacros, modSources, globalModRoutes, dimSolo, monoMaster]);

  // Immediately compute structural cherry-pick hunks whenever comparison target or live session changes
  useEffect(() => {
    if (!isOpen || tab !== 'versions' || !effectiveCompare) {
      setDiffHunks([]);
      setSelectedHunkIds(new Set());
      return;
    }
    const hunks = computeStateHunks(currentBranchState, effectiveCompare.state);
    setDiffHunks(hunks);
    setSelectedHunkIds(new Set(hunks.map((h) => h.id)));
    setHunkPage(0);
  }, [isOpen, tab, currentBranchState, effectiveCompare]);

  // Draw phase-null waveform canvas whenever diffResult or auditionMode changes
  useEffect(() => {
    const canvas = diffCanvasRef.current;
    if (!canvas || !diffResult) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);

    const activeChannels =
      auditionMode === 'A'
        ? diffResult.audioA
        : auditionMode === 'B'
          ? diffResult.audioB
          : diffResult.deltaNull;
    const chL = activeChannels[0] ?? new Float32Array(0);
    const totalFrames = chL.length;
    const totalSec = totalFrames / Math.max(1, diffResult.sampleRate);

    // Highlight audible difference segments
    const styles = getComputedStyle(canvas);
    const accentColor =
      auditionMode === 'delta'
        ? styles.getPropertyValue('--accent').trim() || 'currentColor'
        : styles.getPropertyValue('--primary').trim() || 'currentColor';
    const warnColor = styles.getPropertyValue('--amber').trim() || accentColor;

    if (totalSec > 0 && diffResult.audibleDiffSegments.length > 0) {
      ctx.save();
      ctx.globalAlpha = 0.16;
      ctx.fillStyle = warnColor;
      for (const seg of diffResult.audibleDiffSegments) {
        const x0 = Math.max(0, Math.floor((seg.startSec / totalSec) * width));
        const x1 = Math.min(width, Math.ceil((seg.endSec / totalSec) * width));
        ctx.fillRect(x0, 0, Math.max(2, x1 - x0), height);
      }
      ctx.restore();
    }

    // Center baseline
    ctx.save();
    ctx.globalAlpha = 0.25;
    ctx.strokeStyle = accentColor;
    ctx.beginPath();
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.stroke();
    ctx.restore();

    if (totalFrames === 0) return;

    ctx.strokeStyle = accentColor;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    const stride = Math.max(1, Math.floor(totalFrames / width));
    const mid = height / 2;
    for (let x = 0; x < width; x++) {
      const start = x * stride;
      const end = Math.min(totalFrames, start + stride);
      let peak = 0;
      for (let i = start; i < end; i++) {
        const a = Math.abs(chL[i]);
        if (a > peak) peak = a;
      }
      const amp = Math.min(1, peak) * (mid - 3);
      ctx.moveTo(x, mid - amp);
      ctx.lineTo(x, mid + amp);
    }
    ctx.stroke();
  }, [diffResult, auditionMode]);

  const handleComputeAudioDiff = useCallback(async (): Promise<AcousticDiffResult | null> => {
    if (!effectiveCompare) {
      toast.info('Save a snapshot or create another branch to run Audio Diff');
      return null;
    }
    stopAudition();
    setDiffBusy(true);
    try {
      const effectiveRenderFn: BranchRenderFn =
        renderBranchFn ?? ((st, opts) => dawEngine.renderBranchState(st, undefined, opts));
      const result = await computeAcousticBranchDiff({
        stateA: currentBranchState,
        stateB: effectiveCompare.state,
        branchAId: activeBranch,
        branchBId: effectiveCompare.label,
        renderFn: effectiveRenderFn,
      });
      setDiffResult(result);
      setDiffHunks(result.hunks);
      setSelectedHunkIds(new Set(result.hunks.map((h) => h.id)));
      setHunkPage(0);
      return result;
    } catch (err) {
      console.warn('[Branch] Audio diff computation failed:', err);
      toast.error(sanitizeUiError(err, 'Could not compute audio diff'));
      return null;
    } finally {
      setDiffBusy(false);
    }
  }, [effectiveCompare, currentBranchState, activeBranch, renderBranchFn, stopAudition]);

  const handlePlayAudition = useCallback(
    async (mode: 'A' | 'B' | 'delta') => {
      setAuditionMode(mode);
      if (auditionPlaying && auditionMode === mode) {
        stopAudition();
        return;
      }
      const resolvedDiff = diffResult ?? (await handleComputeAudioDiff());
      if (!resolvedDiff) return;
      stopAudition();
      const targetChannels =
        mode === 'A'
          ? resolvedDiff.audioA
          : mode === 'B'
            ? resolvedDiff.audioB
            : resolvedDiff.deltaNull;
      const frames = targetChannels[0]?.length ?? 0;
      if (frames === 0) {
        toast.info('No rendered audio available for audition');
        return;
      }
      const AudioCtx =
        typeof window !== 'undefined'
          ? window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
          : undefined;
      if (!AudioCtx) return;

      try {
        if (!auditionCtxRef.current || auditionCtxRef.current.state === 'closed') {
          auditionCtxRef.current = new AudioCtx();
        }
        const ctx = auditionCtxRef.current;
        if (ctx.state === 'suspended') {
          await ctx.resume();
        }
        const buf = ctx.createBuffer(targetChannels.length, frames, resolvedDiff.sampleRate || 48000);
        targetChannels.forEach((ch, idx) => {
          buf.getChannelData(idx).set(ch);
        });
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.onended = () => {
          if (auditionSourceRef.current === src) {
            auditionSourceRef.current = null;
            setAuditionPlaying(false);
          }
        };
        auditionSourceRef.current = src;
        setAuditionPlaying(true);
        src.start();
      } catch (err) {
        console.warn('[Branch] Audition playback failed:', err);
        setAuditionPlaying(false);
      }
    },
    [auditionPlaying, auditionMode, diffResult, handleComputeAudioDiff, stopAudition],
  );

  const toggleHunk = (id: string) => {
    setSelectedHunkIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleMergeSelectedHunks = async () => {
    if (!effectiveCompare || selectedHunkIds.size === 0) return;
    setBusy(true);
    try {
      const chosenIds = Array.from(selectedHunkIds);
      const rawMerged = applySelectedHunks(currentBranchState, effectiveCompare.state, chosenIds);
      const merged = {
        ...rawMerged,
        tracks: (rawMerged.tracks ?? []).map((t) => ({
          ...t,
          mixer: {
            volume: t.volume,
            pan: t.pan,
            muted: Boolean(t.muted),
            solo: Boolean(t.solo),
          },
        })),
      };
      hydrateStoreFromLoro(merged, { recordHistory: true });
      syncStoreToLoro('local:merge', true);

      const loroSnapshotB64 = dawDoc.exportLoroSnapshotBase64();
      const loroFrontier = dawDoc.getLoroFrontiers();
      const mergeMessage = `Merged ${chosenIds.length} change${chosenIds.length === 1 ? '' : 's'} from ${effectiveCompare.label} into ${activeBranch}`;

      if (songId) {
        await editingClient
          .dagSnapshot(songId, {
            branchName: activeBranch,
            message: mergeMessage,
            state: merged,
            loroSnapshotB64,
            loroFrontier,
            provenance: 'merge',
          })
          .catch((err) => {
            console.warn('[Branch] Failed to persist merge snapshot remotely:', err);
          });
      }

      setDiffResult(null);
      toast.success(mergeMessage);
      await onSaved();
      await refreshDag();
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not merge selected changes'));
    } finally {
      setBusy(false);
    }
  };

  const totalSnapPages = Math.max(1, Math.ceil(allSnapshots.length / SNAPSHOTS_PER_PAGE));
  const clampedSnapPage = Math.min(snapPage, totalSnapPages - 1);
  const visibleSnapshots = allSnapshots.slice(
    clampedSnapPage * SNAPSHOTS_PER_PAGE,
    (clampedSnapPage + 1) * SNAPSHOTS_PER_PAGE,
  );

  const totalHunkPages = Math.max(1, Math.ceil(diffHunks.length / HUNKS_PER_PAGE));
  const clampedHunkPage = Math.min(hunkPage, totalHunkPages - 1);
  const visibleHunks = diffHunks.slice(
    clampedHunkPage * HUNKS_PER_PAGE,
    (clampedHunkPage + 1) * HUNKS_PER_PAGE,
  );

  const totalMemberPages = Math.max(1, Math.ceil(members.length / MEMBERS_PER_PAGE));
  const clampedMemberPage = Math.min(memberPage, totalMemberPages - 1);
  const visibleMembers = members.slice(
    clampedMemberPage * MEMBERS_PER_PAGE,
    (clampedMemberPage + 1) * MEMBERS_PER_PAGE,
  );

  const handleCreateBranch = async () => {
    const clean = sanitizeBranchSlug(newBranchName);
    if (!clean) {
      toast.error('Enter a branch name');
      return;
    }
    setBusy(true);
    try {
      const currentSnap = buildCurrentBranchSnapshot(activeBranch);
      setBranchStates((prev) => ({ ...prev, [activeBranch]: currentSnap, [clean]: { ...currentSnap, branchId: clean } }));
      syncStoreToLoro('local:branch');
      const loroSnapshotB64 = dawDoc.exportLoroSnapshotBase64();
      const loroFrontier = dawDoc.getLoroFrontiers();

      await editingClient.dagCreateBranch(songId, { name: clean, activate: true });
      await editingClient
        .dagSnapshot(songId, {
          branchName: clean,
          message: `Branched ${clean} from ${activeBranch}`,
          state: currentSnap,
          loroSnapshotB64,
          loroFrontier,
          provenance: 'human',
        })
        .catch((err) => {
          console.warn('[Branch] Initial branch snapshot sync failed:', err);
        });

      onBranchChange(clean);
      setNewBranchName('');
      setDiffResult(null);
      toast.success(`Switched to branch ${clean}`);
      await refreshDag();
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not create branch'));
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchBranch = async (name: string) => {
    if (name === activeBranch) return;
    setBusy(true);
    stopAudition();
    try {
      // Cache outgoing branch state before switching so Audio Diff can immediately compare A vs B
      const outgoing = buildCurrentBranchSnapshot(activeBranch);
      setBranchStates((prev) => ({ ...prev, [activeBranch]: outgoing }));

      const res = await editingClient.dagSwitchBranch(songId, { branchName: name });
      const { loroB64, state } = extractSwitchSnapshotPayload(res);

      let hydrated = false;
      if (loroB64) {
        dawDoc.reset();
        if (dawDoc.importLoroBase64(loroB64)) {
          hydrated = hydrateStoreFromLoro(dawDoc);
        }
      }
      if (!hydrated && state) {
        hydrated = hydrateStoreFromLoro(state);
        if (hydrated) {
          dawDoc.reset();
          syncStoreToLoro('hydrate:branch');
        }
      }
      if (!hydrated && branchStates[name]) {
        hydrated = hydrateStoreFromLoro(branchStates[name]);
        if (hydrated) {
          dawDoc.reset();
          syncStoreToLoro('hydrate:branch');
        }
      }

      onBranchChange(name);
      setDiffResult(null);
      toast.success(`Switched to ${name}`);
      await refreshDag();
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not switch branch'));
    } finally {
      setBusy(false);
    }
  };

  const handleMergeIntoMain = async (sourceBranch: string) => {
    if (sourceBranch === 'main') return;
    setBusy(true);
    try {
      const res = await editingClient.dagMergeBranch(songId, {
        sourceBranchName: sourceBranch,
        targetBranchName: 'main',
      });
      const { loroB64, state } = extractSwitchSnapshotPayload(res);
      if (loroB64) {
        dawDoc.reset();
        if (dawDoc.importLoroBase64(loroB64)) {
          hydrateStoreFromLoro(dawDoc);
        }
      } else if (state) {
        hydrateStoreFromLoro(state);
        syncStoreToLoro('hydrate:merge');
      }
      onBranchChange('main');
      setDiffResult(null);
      toast.success(`Merged ${sourceBranch} into main`);
      await refreshDag();
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not merge branch'));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSnapshot = async () => {
    const msg =
      snapshotNote.trim() ||
      `${activeBranch} snapshot (${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`;
    if (!userAddress) {
      toast.error('Sign in to save snapshots');
      return;
    }
    setBusy(true);
    try {
      const st = useDawStore.getState();
      const ensured = ensureMasterChainDevices(st.tracks);
      const snapshot = {
        tracks: st.tracks.map((t) => ({
          ...t,
          ...(t.id === 'master' ? { devices: ensured.devices } : {}),
          clips: t.clips.map(({ buffer: _buf, ...clip }) => clip),
        })),
        bpm: st.bpm,
        duration: st.duration,
        timeSignature: st.timeSignature,
        originals: st.originals,
        sectionEdits: st.sectionEdits,
        automationLanes: st.automationLanes,
        modRoutes: st.modRoutes,
        auxReturns: st.auxReturns,
        auxBuses: st.auxBuses,
        vcaGroups: st.vcaGroups,
        tempoMap: st.tempoMap,
        meterMap: st.meterMap,
        markers: st.markers,
        modMacros: st.modMacros,
        modSources: st.modSources,
        globalModRoutes: st.globalModRoutes,
        dimSolo: st.dimSolo,
        monoMaster: st.monoMaster,
        songScore: st.songScore,
        reviewComments,
      };
      syncStoreToLoro('local:snapshot', true);
      const loroSnapshotB64 = dawDoc.exportLoroSnapshotBase64();
      const loroFrontier = dawDoc.getLoroFrontiers();

      await editingClient.dagSnapshot(songId, {
        branchName: activeBranch,
        message: msg,
        state: snapshot,
        loroSnapshotB64,
        loroFrontier,
        provenance: 'human',
      });
      setSnapshotNote('');
      toast.success('Snapshot saved');
      await onSaved();
      await refreshDag();
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not save snapshot'));
    } finally {
      setBusy(false);
    }
  };

  const handleRevertLast = async () => {
    setBusy(true);
    try {
      const undone = revertLastChange();
      await editingClient.dagRevertLast(songId, { branchName: activeBranch }).catch((err) => {
        console.warn('[Branch] Remote revert-last failed:', err);
      });
      if (undone) {
        syncStoreToLoro('local:revert');
        toast.success('Reverted last change');
      } else {
        toast.info('No earlier local change to revert');
      }
      await refreshDag();
    } finally {
      setBusy(false);
    }
  };

  const handleRevertAll = async () => {
    setBusy(true);
    try {
      await revertAllChanges();
      await editingClient.dagRevertAll(songId, { branchName: activeBranch }).catch((err) => {
        console.warn('[Branch] Remote revert-all failed:', err);
      });
      syncStoreToLoro('local:revert-all');
      toast.success('Reverted all changes to original');
      onClose();
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Revert failed'));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleLive = async () => {
    if (connected) {
      stopLiveAudioBus();
      roomSync.disconnect();
      setConnected(false);
      setTransportMode('disconnected');
      setRoomId(null);
      setRoomRole(null);
      onLiveStatusChange(false, 0);
      toast.message('Disconnected from Live Room');
      return;
    }
    setBusy(true);
    setRevokedNotice(null);
    try {
      const info = await roomSync.connectRoom({ songId });
      setRoomId(info.songId);
      setRoomRole(info.role);
      setTransportMode(info.transport);
      setConnected(true);
      onLiveStatusChange(true, Math.max(1, roomSync.getPresence().length + 1));
      toast.success(`Live Room active (${info.role})`);
      await refreshMembers();
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not start Live Room'));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!isOpen || tab !== 'live') {
      setSuggestionsOpen(false);
      return;
    }
    const q = inviteAddress.trim();
    if (!q) {
      setSuggestions([]);
      setSuggestionsOpen(false);
      setSearchingUsers(false);
      setActiveSuggestionIdx(-1);
      return;
    }
    if (selectedInvite) {
      const pickedLabel = selectedInvite.nickname
        ? `@${selectedInvite.nickname}`
        : selectedInvite.evmAddress || selectedInvite.svmAddress;
      if (q.toLowerCase() === pickedLabel.toLowerCase()) {
        return;
      }
    }

    const controller = new AbortController();
    setSearchingUsers(true);
    const timer = window.setTimeout(() => {
      void roomsClient
        .searchUsers(q, 5, controller.signal)
        .then((list) => {
          if (controller.signal.aborted) return;
          const items = Array.isArray(list) ? list.slice(0, 5) : [];
          setSuggestions(items);
          setActiveSuggestionIdx(items.length > 0 ? 0 : -1);
          setSuggestionsOpen(true);
        })
        .catch((err) => {
          console.warn('[Branch] Collaborator lookup failed:', err);
          if (!controller.signal.aborted) {
            setSuggestions([]);
            setSuggestionsOpen(false);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearchingUsers(false);
        });
    }, 120);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [isOpen, tab, inviteAddress, selectedInvite]);

  const memberAddressSet = useMemo(
    () => new Set(members.map((m) => m.address.toLowerCase())),
    [members],
  );

  const getSuggestionStatus = useCallback(
    (item: UserSuggestion): 'owner' | 'member' | null => {
      const evm = item.evmAddress?.toLowerCase() || '';
      const svm = item.svmAddress?.toLowerCase() || '';
      const self = userAddress?.toLowerCase() || '';
      if (self && (evm === self || svm === self)) return 'owner';
      if ((evm && memberAddressSet.has(evm)) || (svm && memberAddressSet.has(svm))) return 'member';
      return null;
    },
    [memberAddressSet, userAddress],
  );

  const handleSelectSuggestion = (item: UserSuggestion) => {
    if (getSuggestionStatus(item)) return;
    const primaryAddr = item.evmAddress || item.svmAddress;
    if (!primaryAddr) return;
    setSelectedInvite(item);
    setInviteAddress(item.nickname ? `@${item.nickname}` : primaryAddr);
    setSuggestionsOpen(false);
    setActiveSuggestionIdx(-1);
    inviteInputRef.current?.focus();
  };

  const handleInviteMember = async () => {
    const target = selectedInvite
      ? selectedInvite.evmAddress || selectedInvite.svmAddress
      : inviteAddress.trim();
    if (!target) {
      toast.error('Enter a collaborator handle or address');
      return;
    }
    setBusy(true);
    try {
      const res = await roomsClient.addMember(songId, target, inviteRole);
      const added =
        res?.member && typeof res.member === 'object' ? (res.member as Record<string, unknown>) : null;
      const addedLabel =
        typeof added?.nickname === 'string' && added.nickname.trim()
          ? `@${added.nickname.trim()}`
          : typeof added?.user_address === 'string'
            ? shortAddr(added.user_address)
            : shortAddr(target);
      setInviteAddress('');
      setSelectedInvite(null);
      setSuggestions([]);
      setSuggestionsOpen(false);
      setActiveSuggestionIdx(-1);
      toast.success(`Added ${addedLabel} as ${inviteRole}`);
      await refreshMembers();
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not add collaborator'));
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveMember = async (address: string) => {
    setBusy(true);
    try {
      await roomsClient.removeMember(songId, address);
      toast.success('Collaborator removed');
      await refreshMembers();
    } catch (err) {
      toast.error(sanitizeUiError(err, 'Could not remove collaborator'));
    } finally {
      setBusy(false);
    }
  };

  const handleCopyRoomLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      toast.success('Session link copied');
    } catch (err) {
      console.warn('[Branch] Clipboard copy failed:', err);
      toast.error('Could not copy link');
    }
  };

  const ensureOpusBus = useCallback((): LiveOpusBus => {
    if (!opusBusRef.current) {
      opusBusRef.current = new LiveOpusBus(roomSync);
    }
    return opusBusRef.current;
  }, []);

  const handleTogglePublishAudio = async () => {
    if (opusPublishing) {
      opusCaptureUnsubRef.current?.();
      opusCaptureUnsubRef.current = null;
      try {
        dspHost.setCaptureActive(false);
      } catch (err) {
        console.warn('[Branch] Stop audio capture failed:', err);
      }
      opusBusRef.current?.stopPublisher();
      setOpusPublishing(false);
      return;
    }
    if (!connected) {
      toast.info('Go Live first before streaming audio');
      return;
    }
    if (!opusSupported) {
      toast.error('Live audio streaming is unavailable in this browser');
      return;
    }
    try {
      await dawEngine.init();
      if (typeof dspHost.ensureMicInputConnected === 'function') {
        await dspHost.ensureMicInputConnected();
      }
      const bus = ensureOpusBus();
      bus.startPublisher();
      opusCaptureUnsubRef.current?.();
      opusCaptureUnsubRef.current = dspHost.subscribeCaptureChunks((left, right) => {
        bus.encodePcmFrame(left, right);
      });
      dspHost.setCaptureActive(true);
      setOpusPublishing(true);
      toast.success('Live audio stream active');
    } catch (err) {
      console.warn('[Branch] Failed to start live audio stream:', err);
      setOpusPublishing(false);
      toast.error(sanitizeUiError(err, 'Could not start live audio stream'));
    }
  };

  const handleToggleMonitorAudio = async () => {
    if (opusMonitoring) {
      opusBusRef.current?.stopSubscriber();
      setOpusMonitoring(false);
      return;
    }
    if (!connected) {
      toast.info('Go Live first before monitoring live room audio');
      return;
    }
    if (!opusSupported) {
      toast.error('Live audio monitoring is unavailable in this browser');
      return;
    }
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!opusMonitorCtxRef.current || opusMonitorCtxRef.current.state === 'closed') {
        opusMonitorCtxRef.current = new AudioCtx();
      }
      const ctx = opusMonitorCtxRef.current;
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      const bus = ensureOpusBus();
      bus.startSubscriber(ctx);
      setOpusMonitoring(true);
      toast.success('Monitoring live room audio');
    } catch (err) {
      console.warn('[Branch] Failed to monitor live audio:', err);
      setOpusMonitoring(false);
      toast.error(sanitizeUiError(err, 'Could not start audio monitor'));
    }
  };

  const handleToggleTalkback = async () => {
    const next = !talkbackOn;
    if (!next) {
      stopTalkbackHardware();
      setTalkbackOn(false);
      dawEngine.setMonitorTalkbackDim(false);
      return;
    }

    setTalkbackOn(true);
    dawEngine.setMonitorTalkbackDim(true);

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: false,
        },
      });
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = dspHost.getAudioContext() ?? new AudioCtx();
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      const gateGain = ctx.createGain();
      gateGain.gain.value = 0.0;
      const cueTrim = ctx.createGain();
      cueTrim.gain.value = 0.35;

      src.connect(analyser);
      analyser.connect(gateGain);
      gateGain.connect(cueTrim);
      cueTrim.connect(ctx.destination);

      talkbackStreamRef.current = stream;
      talkbackCtxRef.current = ctx;
      talkbackSrcRef.current = src;
      talkbackAnalyserRef.current = analyser;
      talkbackGainRef.current = gateGain;

      const timeBuf = new Float32Array(analyser.fftSize);
      const tickGate = () => {
        const an = talkbackAnalyserRef.current;
        const g = talkbackGainRef.current;
        const ac = talkbackCtxRef.current;
        if (!an || !g || !ac) return;
        an.getFloatTimeDomainData(timeBuf);
        let sumSq = 0;
        for (let i = 0; i < timeBuf.length; i++) sumSq += timeBuf[i] * timeBuf[i];
        const rms = Math.sqrt(sumSq / timeBuf.length);
        const target = rms >= 0.008 ? 1.0 : 0.02;
        g.gain.setTargetAtTime(target, ac.currentTime, target > 0.5 ? 0.008 : 0.09);
        talkbackRafRef.current = requestAnimationFrame(tickGate);
      };
      if (typeof requestAnimationFrame === 'function') {
        talkbackRafRef.current = requestAnimationFrame(tickGate);
      }
    } catch (err) {
      stopTalkbackHardware();
      setTalkbackOn(false);
      dawEngine.setMonitorTalkbackDim(false);
      toast.error(sanitizeUiError(err, 'Microphone access unavailable for Talkback'));
    }
  };

  const commitReviewComments = useCallback((next: ReviewComment[]) => {
    setReviewComments(next);
    dawDoc.setMap('project', 'reviewComments', next, true, 'local:review-comments');
  }, []);

  const handleAddReviewComment = () => {
    const clean = commentText.trim();
    if (!clean) return;
    const item: ReviewComment = {
      id: `cmt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      timeSec: Number(Math.max(0, playhead).toFixed(2)),
      trackId: selectedTrackId || null,
      author: userAddress ? shortAddr(userAddress) : 'You',
      text: clean,
      resolved: false,
      createdAt: Date.now(),
    };
    commitReviewComments([item, ...reviewComments]);
    setCommentText('');
    setCommentPage(0);
  };

  const handleToggleCommentResolved = (id: string) => {
    commitReviewComments(
      reviewComments.map((c) => (c.id === id ? { ...c, resolved: !c.resolved } : c)),
    );
  };

  const handleDeleteComment = (id: string) => {
    commitReviewComments(reviewComments.filter((c) => c.id !== id));
  };

  const handleJumpToComment = (timeSec: number) => {
    setPlayhead(timeSec);
    dawEngine.seek(timeSec);
  };

  const totalCommentPages = Math.max(1, Math.ceil(reviewComments.length / COMMENTS_PER_PAGE));
  const clampedCommentPage = Math.min(commentPage, totalCommentPages - 1);
  const visibleComments = reviewComments.slice(
    clampedCommentPage * COMMENTS_PER_PAGE,
    (clampedCommentPage + 1) * COMMENTS_PER_PAGE,
  );

  const selectedHunkCount = selectedHunkIds.size;
  const transportBadge = transportMode === 'websocket' ? 'LIVE STREAM' : 'OFFLINE';

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={tab === 'versions' ? 'BRANCHES & AUDIO DIFF' : 'LIVE ROOM'}
      size="lg"
      className="c1-branch-modal"
    >
      <div className="c1-modal-stack">
        <div className="c1-modal-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'versions'}
            className={`c1-modal-tab ${tab === 'versions' ? 'active' : ''}`}
            onClick={() => setTab('versions')}
          >
            <GitBranch size={12} />
            <span>BRANCHES &amp; DIFF</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'live'}
            className={`c1-modal-tab ${tab === 'live' ? 'active' : ''}`}
            onClick={() => setTab('live')}
          >
            <Radio size={12} />
            <span>LIVE ROOM</span>
            {connected && <span className="c1-dot-live" />}
          </button>
        </div>

        {tab === 'versions' ? (
          <div className="c1-modal-section c1-branch-versions" data-mobile-subtab={mobileSubTab}>
            <div className="c1-branch-mobile-subtabs" role="tablist" aria-label="Branch sections">
              <button
                type="button"
                role="tab"
                aria-selected={mobileSubTab === 'branches'}
                className={`c1-modal-tab ${mobileSubTab === 'branches' ? 'active' : ''}`}
                onClick={() => setMobileSubTab('branches')}
              >
                BRANCHES ({branches.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mobileSubTab === 'diff'}
                className={`c1-modal-tab ${mobileSubTab === 'diff' ? 'active' : ''}`}
                onClick={() => setMobileSubTab('diff')}
              >
                DIFF
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mobileSubTab === 'history'}
                className={`c1-modal-tab ${mobileSubTab === 'history' ? 'active' : ''}`}
                onClick={() => setMobileSubTab('history')}
              >
                HISTORY ({allSnapshots.length})
              </button>
            </div>

            <div className="c1-branch-scroll-free-body">
            <div className="c1-branch-strip c1-branch-pane-branches">
              <div className="c1-branch-pills">
                {branches.map((br) => {
                  const isCurrent = br.name === activeBranch;
                  return (
                    <div key={br.name} className="c1-branch-pill-group">
                      <button
                        type="button"
                        disabled={busy}
                        className={`c1-btn c1-btn-sm ${isCurrent ? 'c1-btn-green' : ''}`}
                        onClick={() => void handleSwitchBranch(br.name)}
                      >
                        <GitBranch size={11} />
                        <span>{br.name}</span>
                      </button>
                      {isCurrent && br.name !== 'main' && (
                        <Tooltip title="Merge into Main" description={`Merge branch ${br.name} into main`}>
                          <button
                            type="button"
                            disabled={busy}
                            className="c1-btn c1-btn-xs c1-btn-cyan"
                            onClick={() => void handleMergeIntoMain(br.name)}
                            aria-label={`Merge ${br.name} into main`}
                          >
                            <GitMerge size={10} />
                            <span>MERGE</span>
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="c1-inline-form">
                <input
                  type="text"
                  className="c1-modal-input"
                  value={newBranchName}
                  onChange={(e) => setNewBranchName(e.target.value)}
                  placeholder="New branch (e.g. mix-v2, alt-chorus)…"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleCreateBranch();
                    }
                  }}
                />
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleCreateBranch()}>
                  <Plus size={12} /> BRANCH
                </Button>
              </div>
            </div>

            {/* Phase-Null Acoustic Audio Diff Card (Screen 08) */}
            <div className="c1-diff-card c1-branch-pane-diff">
              <div className="c1-diff-head">
                <span className="c1-diff-title">
                  <GitCompare size={12} />
                  <span>PHASE-NULL AUDIO DIFF</span>
                </span>
                <div className="c1-diff-controls">
                  {compareCandidates.length > 0 && (
                    <select
                      aria-label="Compare against version"
                      className="c1-diff-select"
                      value={effectiveCompare?.id ?? ''}
                      onChange={(e) => {
                        setCompareTarget(e.target.value);
                        setDiffResult(null);
                      }}
                    >
                      {compareCandidates.map((cand) => (
                        <option key={cand.id} value={cand.id}>
                          vs {cand.label}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    className="c1-btn c1-btn-xs c1-btn-cyan"
                    disabled={diffBusy || !effectiveCompare}
                    onClick={() => void handleComputeAudioDiff()}
                  >
                    {diffBusy ? <Loader2 size={10} className="song-spin" /> : <GitCompare size={10} />}
                    <span>{diffBusy ? 'DIFFING…' : 'AUDIO DIFF'}</span>
                  </button>
                </div>
              </div>

              <div className="c1-diff-audition-bar" role="group" aria-label="Audio diff audition mode">
                <button
                  type="button"
                  className={`c1-btn c1-btn-xs ${auditionMode === 'A' ? 'c1-btn-green' : ''}`}
                  disabled={!effectiveCompare}
                  onClick={() => void handlePlayAudition('A')}
                >
                  {auditionPlaying && auditionMode === 'A' ? <Square size={9} /> : <Play size={9} />}
                  <span>A · {activeBranch}</span>
                </button>
                <button
                  type="button"
                  className={`c1-btn c1-btn-xs ${auditionMode === 'B' ? 'c1-btn-green' : ''}`}
                  disabled={!effectiveCompare}
                  onClick={() => void handlePlayAudition('B')}
                >
                  {auditionPlaying && auditionMode === 'B' ? <Square size={9} /> : <Play size={9} />}
                  <span>B · {effectiveCompare?.label ?? 'target'}</span>
                </button>
                <button
                  type="button"
                  className={`c1-btn c1-btn-xs ${auditionMode === 'delta' ? 'c1-btn-cyan' : ''}`}
                  disabled={!effectiveCompare}
                  onClick={() => void handlePlayAudition('delta')}
                >
                  {auditionPlaying && auditionMode === 'delta' ? <Square size={9} /> : <Play size={9} />}
                  <span>Δ · A − B Hear</span>
                </button>
                {auditionPlaying && (
                  <button
                    type="button"
                    className="c1-btn c1-btn-xs c1-btn-danger"
                    onClick={stopAudition}
                    aria-label="Stop audition"
                  >
                    <Square size={9} />
                    <span>STOP</span>
                  </button>
                )}
              </div>

              <div className="c1-diff-wave-wrap">
                <canvas
                  ref={diffCanvasRef}
                  width={420}
                  height={44}
                  className="c1-diff-canvas"
                  aria-label="Phase-null audio difference waveform"
                />
                {diffResult ? (
                  <div className="c1-diff-metrics">
                    <span className="c1-diff-metric">
                      Residual Δ: <strong>{formatDbReadout(diffResult.rmsDeltaDb)}</strong>
                    </span>
                    <span className="c1-diff-metric">
                      Loudness Δ: <strong>{formatLufsReadout(diffResult.lufsDelta)}</strong>
                    </span>
                    <span className="c1-diff-metric is-phase">
                      {diffResult.nullCorrelation >= 0.99
                        ? 'Phase Locked'
                        : `Correlation ${Math.round(diffResult.nullCorrelation * 100)}%`}
                    </span>
                  </div>
                ) : (
                  <div className="c1-diff-metrics">
                    <span className="c1-diff-metric">
                      {effectiveCompare
                        ? 'Run Audio Diff to render phase-null residual & loudness delta'
                        : 'Save a milestone or create a branch to compare mixes'}
                    </span>
                  </div>
                )}
                {diffResult && diffResult.audibleDiffSegments.length > 0 && (
                  <div className="c1-diff-segments">
                    {diffResult.audibleDiffSegments.slice(0, 4).map((seg, idx) => (
                      <span key={`${seg.startSec}-${idx}`} className="c1-diff-seg-pill">
                        {formatTimecode(seg.startSec, false)}–{formatTimecode(seg.endSec, false)}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Cherry-Pick Merge Hunks */}
              {diffHunks.length > 0 && (
                <div className="c1-hunks-box">
                  <div className="c1-list-head">
                    <span>CHERRY-PICK MERGE HUNKS ({diffHunks.length})</span>
                    <div className="c1-diff-controls">
                      <button
                        type="button"
                        className="c1-btn c1-btn-xs"
                        onClick={() => setSelectedHunkIds(new Set(diffHunks.map((h) => h.id)))}
                      >
                        ALL
                      </button>
                      <button
                        type="button"
                        className="c1-btn c1-btn-xs"
                        onClick={() => setSelectedHunkIds(new Set())}
                      >
                        NONE
                      </button>
                      {totalHunkPages > 1 && (
                        <div className="c1-pager">
                          <button
                            type="button"
                            className="c1-btn c1-btn-xs"
                            disabled={clampedHunkPage <= 0}
                            onClick={() => setHunkPage((p) => Math.max(0, p - 1))}
                            aria-label="Previous hunks page"
                          >
                            <ChevronLeft size={11} />
                          </button>
                          <span>
                            {clampedHunkPage + 1}/{totalHunkPages}
                          </span>
                          <button
                            type="button"
                            className="c1-btn c1-btn-xs"
                            disabled={clampedHunkPage >= totalHunkPages - 1}
                            onClick={() => setHunkPage((p) => Math.min(totalHunkPages - 1, p + 1))}
                            aria-label="Next hunks page"
                          >
                            <ChevronRight size={11} />
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="c1-list-rows">
                    {visibleHunks.map((hunk) => {
                      const checked = selectedHunkIds.has(hunk.id);
                      return (
                        <label
                          key={hunk.id}
                          className={`c1-hunk-row ${checked ? 'is-selected' : ''}`}
                        >
                          <input
                            type="checkbox"
                            className="c1-hunk-check"
                            checked={checked}
                            onChange={() => toggleHunk(hunk.id)}
                          />
                          <span className="c1-hunk-code">{trackShortCode(hunk)}</span>
                          <span className="c1-hunk-summary">{hunk.summary}</span>
                          <span className="c1-hunk-tag">{HUNK_KIND_LABELS[hunk.kind]}</span>
                        </label>
                      );
                    })}
                  </div>

                  <div className="c1-hunk-actions">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busy || selectedHunkCount === 0}
                      onClick={() => void handleMergeSelectedHunks()}
                    >
                      <GitMerge size={12} />
                      <span>
                        Merge {selectedHunkCount} Hunk{selectedHunkCount === 1 ? '' : 's'} into {activeBranch}
                      </span>
                    </Button>
                  </div>
                </div>
              )}
            </div>

            <div className="c1-inline-form c1-branch-pane-history">
              <input
                type="text"
                className="c1-modal-input"
                value={snapshotNote}
                onChange={(e) => setSnapshotNote(e.target.value)}
                placeholder="Snapshot note (e.g. Chorus vocal pocket locked)…"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleSaveSnapshot();
                  }
                }}
              />
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void handleSaveSnapshot()}>
                <GitCommit size={12} /> SAVE
              </Button>
            </div>

            <div className="c1-list-card c1-branch-pane-history">
              <div className="c1-list-head">
                <span>SNAPSHOT HISTORY ({allSnapshots.length})</span>
                {totalSnapPages > 1 && (
                  <div className="c1-pager">
                    <button
                      type="button"
                      className="c1-btn c1-btn-xs"
                      disabled={clampedSnapPage <= 0}
                      onClick={() => setSnapPage((p) => Math.max(0, p - 1))}
                      aria-label="Previous snapshots page"
                    >
                      <ChevronLeft size={11} />
                    </button>
                    <span>
                      {clampedSnapPage + 1}/{totalSnapPages}
                    </span>
                    <button
                      type="button"
                      className="c1-btn c1-btn-xs"
                      disabled={clampedSnapPage >= totalSnapPages - 1}
                      onClick={() => setSnapPage((p) => Math.min(totalSnapPages - 1, p + 1))}
                      aria-label="Next snapshots page"
                    >
                      <ChevronRight size={11} />
                    </button>
                  </div>
                )}
              </div>

              {visibleSnapshots.length === 0 ? (
                <div className="c1-list-empty">No saved snapshots yet. Save a milestone above.</div>
              ) : (
                <div className="c1-list-rows">
                  {visibleSnapshots.map((item) => (
                    <div key={item.id} className="c1-list-row">
                      <div className="c1-list-row-info">
                        <span className="c1-list-row-title">{item.message || 'Snapshot'}</span>
                        <span className="c1-list-row-meta">{formatCommitTime(item.created_at)}</span>
                      </div>
                      <div className="c1-diff-controls">
                        <button
                          type="button"
                          className="c1-btn c1-btn-xs"
                          disabled={busy || !item.timeline_snapshot}
                          onClick={() => {
                            setCompareTarget(`snap:${item.id}`);
                            setDiffResult(null);
                            setMobileSubTab('diff');
                          }}
                        >
                          DIFF
                        </button>
                        <Tooltip
                          title="Restore Snapshot"
                          description="Replace current session with this saved milestone"
                        >
                          <button
                            type="button"
                            className="c1-btn c1-btn-xs c1-btn-cyan"
                            disabled={busy || !item.timeline_snapshot}
                            onClick={() => {
                              const restored = commitToBranchState(item, activeBranch);
                              if (restored) {
                                hydrateStoreFromLoro(restored, { recordHistory: true });
                                syncStoreToLoro('local:restore');
                                toast.success('Snapshot restored');
                                onClose();
                              }
                            }}
                          >
                            RESTORE
                          </button>
                        </Tooltip>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            </div>

            <div className="c1-revert-bar">
              <Tooltip title="Revert Last" description="Undo the most recent change on this branch">
                <button
                  type="button"
                  className="c1-btn c1-btn-sm c1-btn-amber"
                  disabled={busy || !canRevertLast}
                  onClick={() => void handleRevertLast()}
                >
                  <Undo2 size={12} />
                  <span>REVERT LAST</span>
                </button>
              </Tooltip>
              <Tooltip title="Revert All" description="Reset all uncommitted edits back to original">
                <button
                  type="button"
                  className="c1-btn c1-btn-sm c1-btn-danger"
                  disabled={busy}
                  onClick={() => void handleRevertAll()}
                >
                  <RotateCcw size={12} />
                  <span>REVERT ALL</span>
                </button>
              </Tooltip>
            </div>
          </div>
        ) : (
          <div className="c1-modal-section">
            <div className="c1-live-banner">
              <div className="c1-live-status">
                <span className={`c1-dot-live ${connected ? 'is-on' : 'is-off'}`} />
                <div>
                  <div className="c1-live-title">
                    {connected
                      ? `LIVE · ${(roomRole || 'editor').toUpperCase()} · ${transportBadge}`
                      : 'OFFLINE'}
                  </div>
                  <div className="c1-live-sub">
                    {revokedNotice
                      ? revokedNotice
                      : roomRole === 'viewer' && connected
                        ? 'View-only access — listening to live changes'
                        : roomId
                          ? `Session ${roomId}`
                          : 'Start a live session to collaborate in real time'}
                  </div>
                </div>
              </div>
              <div className="c1-live-actions">
                <Tooltip title="Copy Link" description="Copy session URL to clipboard">
                  <button
                    type="button"
                    className="c1-btn c1-btn-sm"
                    onClick={() => void handleCopyRoomLink()}
                    aria-label="Copy session link"
                  >
                    <Copy size={11} />
                    <span>LINK</span>
                  </button>
                </Tooltip>
                <Tooltip
                  title={connected ? 'Leave Room' : 'Go Live'}
                  description={connected ? 'Disconnect from live collaboration' : 'Connect to sync edits in real time'}
                >
                  <button
                    type="button"
                    disabled={busy}
                    className={`c1-btn c1-btn-sm ${connected ? 'c1-btn-danger' : 'c1-btn-green'}`}
                    onClick={() => void handleToggleLive()}
                  >
                    {connected ? 'LEAVE' : 'GO LIVE'}
                  </button>
                </Tooltip>
              </div>
            </div>

            <div className="c1-diff-audition-bar" role="group" aria-label="Live audio bus and talkback">
              <Tooltip
                title={opusPublishing ? 'Stop Live Audio Stream' : 'Stream Live Audio'}
                description="Send low-latency stereo audio to collaborators in this room"
              >
                <button
                  type="button"
                  className={`c1-btn c1-btn-xs ${opusPublishing ? 'c1-btn-green' : ''}`}
                  disabled={!connected || !opusSupported}
                  aria-pressed={opusPublishing}
                  onClick={() => void handleTogglePublishAudio()}
                >
                  {opusPublishing ? <Mic size={10} /> : <MicOff size={10} />}
                  <span>{opusPublishing ? 'STREAMING' : 'STREAM AUDIO'}</span>
                </button>
              </Tooltip>
              <Tooltip
                title={opusMonitoring ? 'Mute Live Feed' : 'Listen to Live Feed'}
                description="Monitor incoming stereo audio from collaborators"
              >
                <button
                  type="button"
                  className={`c1-btn c1-btn-xs ${opusMonitoring ? 'c1-btn-cyan' : ''}`}
                  disabled={!connected || !opusSupported}
                  aria-pressed={opusMonitoring}
                  onClick={() => void handleToggleMonitorAudio()}
                >
                  <Headphones size={10} />
                  <span>{opusMonitoring ? 'LISTENING' : 'MONITOR FEED'}</span>
                </button>
              </Tooltip>
              <Tooltip
                title="Talkback Dim"
                description="Dim studio monitors while speaking to collaborators"
              >
                <button
                  type="button"
                  className={`c1-btn c1-btn-xs ${talkbackOn ? 'c1-btn-amber' : ''}`}
                  aria-pressed={talkbackOn}
                  onClick={() => void handleToggleTalkback()}
                >
                  <Mic size={10} />
                  <span>{talkbackOn ? 'TALKBACK ON' : 'TALKBACK'}</span>
                </button>
              </Tooltip>
            </div>

            {peers.length > 0 && (
              <div className="c1-peer-strip">
                {peers.slice(0, 4).map((peer) => (
                  <span key={peer.id} className="c1-peer-chip">
                    <span className="c1-dot-cyan" />
                    <span>{peer.label || shortAddr(peer.id)}</span>
                    {typeof peer.playheadSec === 'number' && (
                      <span className="c1-peer-pos">{formatTimecode(peer.playheadSec, false)}</span>
                    )}
                  </span>
                ))}
              </div>
            )}

            {(!roomRole || roomRole === 'owner') && (
              <div className="c1-inline-form c1-invite-form" ref={inviteFormRef}>
                <input
                  ref={inviteInputRef}
                  type="text"
                  role="combobox"
                  aria-autocomplete="list"
                  aria-expanded={suggestionsOpen && suggestions.length > 0}
                  aria-controls={inviteListboxId}
                  aria-activedescendant={
                    suggestionsOpen && activeSuggestionIdx >= 0
                      ? `${inviteListboxId}-opt-${activeSuggestionIdx}`
                      : undefined
                  }
                  autoComplete="off"
                  spellCheck={false}
                  className="c1-modal-input"
                  value={inviteAddress}
                  onChange={(e) => {
                    setSelectedInvite(null);
                    setInviteAddress(e.target.value);
                  }}
                  onFocus={() => {
                    if (suggestions.length > 0 && inviteAddress.trim() && !selectedInvite) {
                      setSuggestionsOpen(true);
                    }
                  }}
                  placeholder="Collaborator handle or address…"
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowDown') {
                      if (suggestions.length > 0) {
                        e.preventDefault();
                        setSuggestionsOpen(true);
                        setActiveSuggestionIdx((prev) => (prev + 1) % suggestions.length);
                      }
                      return;
                    }
                    if (e.key === 'ArrowUp') {
                      if (suggestions.length > 0 && suggestionsOpen) {
                        e.preventDefault();
                        setActiveSuggestionIdx((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
                      }
                      return;
                    }
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      if (suggestionsOpen && activeSuggestionIdx >= 0 && suggestions[activeSuggestionIdx]) {
                        const chosen = suggestions[activeSuggestionIdx];
                        if (!getSuggestionStatus(chosen)) {
                          handleSelectSuggestion(chosen);
                          return;
                        }
                      }
                      void handleInviteMember();
                    }
                  }}
                />
                <Tooltip
                  title="Collaborator Role"
                  description={
                    inviteRole === 'editor'
                      ? 'Editor can modify tracks and save snapshots · Click to switch to Viewer'
                      : 'Viewer can listen and inspect only · Click to switch to Editor'
                  }
                >
                  <button
                    type="button"
                    className={`c1-btn c1-btn-sm ${inviteRole === 'editor' ? 'c1-btn-cyan' : ''}`}
                    onClick={() => setInviteRole((r) => (r === 'editor' ? 'viewer' : 'editor'))}
                  >
                    {inviteRole.toUpperCase()}
                  </button>
                </Tooltip>
                <Button size="sm" variant="primary" disabled={busy} onClick={() => void handleInviteMember()}>
                  <UserPlus size={12} /> ADD
                </Button>
                <Popover
                  open={suggestionsOpen && (suggestions.length > 0 || searchingUsers)}
                  onClose={() => setSuggestionsOpen(false)}
                  anchorRef={inviteFormRef}
                  placement="bottom"
                  align="start"
                  gap={4}
                  matchAnchorWidth
                  mobileSheet={false}
                  role="listbox"
                  ariaLabel="Matching collaborators"
                  className="c1-invite-popover"
                >
                  <div id={inviteListboxId} className="c1-invite-results">
                    {searchingUsers && suggestions.length === 0 ? (
                      <div className="c1-invite-empty">Searching…</div>
                    ) : (
                      suggestions.map((item, idx) => {
                        const primaryAddr = item.evmAddress || item.svmAddress;
                        const status = getSuggestionStatus(item);
                        const label = item.nickname ? `@${item.nickname}` : shortAddr(primaryAddr);
                        const isActive = idx === activeSuggestionIdx;
                        return (
                          <button
                            key={primaryAddr || `${item.nickname}-${idx}`}
                            id={`${inviteListboxId}-opt-${idx}`}
                            type="button"
                            role="option"
                            aria-selected={isActive}
                            aria-disabled={Boolean(status)}
                            disabled={Boolean(status)}
                            className={`c1-invite-option ${isActive ? 'is-active' : ''} ${status ? 'is-disabled' : ''}`}
                            onMouseEnter={() => setActiveSuggestionIdx(idx)}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => handleSelectSuggestion(item)}
                          >
                            <UserAvatar avatar={item.avatar} label={item.nickname || primaryAddr} />
                            <span className="c1-invite-option-info">
                              <span className="c1-invite-option-name">{label}</span>
                              {item.nickname && (
                                <span className="c1-invite-option-addr">{shortAddr(primaryAddr)}</span>
                              )}
                            </span>
                            {status ? (
                              <span className="c1-invite-option-tag">{status === 'owner' ? 'YOU' : 'ADDED'}</span>
                            ) : (
                              <span className="c1-invite-option-tag is-pick">PICK</span>
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>
                </Popover>
              </div>
            )}

            <div className="c1-list-card">
              <div className="c1-list-head">
                <span>
                  <Users size={11} /> MEMBERS ({members.length}) · ONLINE ({connected ? peers.length + 1 : peers.length})
                </span>
                {totalMemberPages > 1 && (
                  <div className="c1-pager">
                    <button
                      type="button"
                      className="c1-btn c1-btn-xs"
                      disabled={clampedMemberPage <= 0}
                      onClick={() => setMemberPage((p) => Math.max(0, p - 1))}
                    >
                      <ChevronLeft size={11} />
                    </button>
                    <span>
                      {clampedMemberPage + 1}/{totalMemberPages}
                    </span>
                    <button
                      type="button"
                      className="c1-btn c1-btn-xs"
                      disabled={clampedMemberPage >= totalMemberPages - 1}
                      onClick={() => setMemberPage((p) => Math.min(totalMemberPages - 1, p + 1))}
                    >
                      <ChevronRight size={11} />
                    </button>
                  </div>
                )}
              </div>

              {visibleMembers.length === 0 ? (
                <div className="c1-list-empty">
                  {connected ? 'Live Room is active. Invite collaborators above.' : 'No collaborators added yet.'}
                </div>
              ) : (
                <div className="c1-list-rows">
                  {visibleMembers.map((member) => {
                    const isOnline = peers.some(
                      (p) => p.address?.toLowerCase() === member.address.toLowerCase(),
                    );
                    const label = member.nickname ? `@${member.nickname}` : shortAddr(member.address);
                    const meta = member.nickname
                      ? `${shortAddr(member.address)} · ${member.role.toUpperCase()}`
                      : member.role.toUpperCase();
                    return (
                      <div key={member.address} className="c1-list-row">
                        <Tooltip title={label} description={member.address}>
                          <div className="c1-list-row-lead">
                            <UserAvatar avatar={member.avatar} label={member.nickname || member.address} />
                            <div className="c1-list-row-info">
                              <span className="c1-list-row-title">
                                {isOnline && <Check size={10} />} {label}
                              </span>
                              <span className="c1-list-row-meta">{meta}</span>
                            </div>
                          </div>
                        </Tooltip>
                        {member.role !== 'owner' && (!roomRole || roomRole === 'owner') && (
                          <Tooltip title={`Remove ${label}`} description="Revoke room access for this collaborator">
                            <button
                              type="button"
                              className="c1-btn c1-btn-xs c1-btn-danger"
                              disabled={busy}
                              onClick={() => void handleRemoveMember(member.address)}
                              aria-label={`Remove ${label}`}
                            >
                              <Trash2 size={10} />
                            </button>
                          </Tooltip>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="c1-list-card">
              <div className="c1-list-head">
                <span>
                  <MessageSquarePlus size={11} /> TIMECODE NOTES ({reviewComments.length})
                </span>
                {totalCommentPages > 1 && (
                  <div className="c1-pager">
                    <button
                      type="button"
                      className="c1-btn c1-btn-xs"
                      disabled={clampedCommentPage <= 0}
                      onClick={() => setCommentPage((p) => Math.max(0, p - 1))}
                      aria-label="Previous notes page"
                    >
                      <ChevronLeft size={11} />
                    </button>
                    <span>
                      {clampedCommentPage + 1}/{totalCommentPages}
                    </span>
                    <button
                      type="button"
                      className="c1-btn c1-btn-xs"
                      disabled={clampedCommentPage >= totalCommentPages - 1}
                      onClick={() => setCommentPage((p) => Math.min(totalCommentPages - 1, p + 1))}
                      aria-label="Next notes page"
                    >
                      <ChevronRight size={11} />
                    </button>
                  </div>
                )}
              </div>

              <div className="c1-inline-form">
                <input
                  type="text"
                  className="c1-modal-input"
                  value={commentText}
                  onChange={(e) => setCommentText(e.target.value)}
                  placeholder={`Pin note at ${formatTimecode(playhead, false)}…`}
                  aria-label="Timecode review note"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddReviewComment();
                    }
                  }}
                />
                <Button size="sm" variant="primary" disabled={!commentText.trim()} onClick={handleAddReviewComment}>
                  <Plus size={12} /> PIN {formatTimecode(playhead, false)}
                </Button>
              </div>

              {visibleComments.length === 0 ? (
                <div className="c1-list-empty">No timecode notes yet. Pin mix feedback at the current playhead.</div>
              ) : (
                <div className="c1-list-rows">
                  {visibleComments.map((cmt) => (
                    <div key={cmt.id} className="c1-list-row">
                      <div className="c1-list-row-lead">
                        <button
                          type="button"
                          className="c1-btn c1-btn-xs c1-btn-cyan"
                          onClick={() => handleJumpToComment(cmt.timeSec)}
                          aria-label={`Jump to ${formatTimecode(cmt.timeSec, false)}`}
                        >
                          {formatTimecode(cmt.timeSec, false)}
                        </button>
                        <div className="c1-list-row-info">
                          <span className="c1-list-row-title">{cmt.text}</span>
                          <span className="c1-list-row-meta">
                            {cmt.author}
                            {cmt.resolved ? ' · Resolved' : ''}
                          </span>
                        </div>
                      </div>
                      <div className="c1-diff-controls">
                        <button
                          type="button"
                          className={`c1-btn c1-btn-xs ${cmt.resolved ? 'c1-btn-green' : ''}`}
                          onClick={() => handleToggleCommentResolved(cmt.id)}
                          aria-label={cmt.resolved ? 'Reopen note' : 'Resolve note'}
                        >
                          <Check size={10} />
                        </button>
                        <button
                          type="button"
                          className="c1-btn c1-btn-xs c1-btn-danger"
                          onClick={() => handleDeleteComment(cmt.id)}
                          aria-label="Delete note"
                        >
                          <Trash2 size={10} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
};
