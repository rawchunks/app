import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  GitBranch,
  GitCommit,
  GitMerge,
  Plus,
  Radio,
  RotateCcw,
  Trash2,
  Undo2,
  UserPlus,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Popover } from '@/components/ui/popover';
import { commit as commitSnapshot } from '@/lib/api/editing';
import { editingClient, roomsClient, type UserSuggestion } from '@/lib/daw/client';
import { dawDoc, useDawStore } from '@/lib/daw/store';
import type { Commit } from '@/lib/daw/types';

export interface BranchItem {
  name: string;
  headId?: string | null;
  active?: boolean;
  updatedAt?: string;
}

export interface RoomMember {
  address: string;
  nickname?: string | null;
  avatar?: string | null;
  role: 'owner' | 'editor' | 'viewer';
}

function shortAddr(addr: string): string {
  const clean = addr.trim();
  if (clean.length < 14) return clean;
  return clean.startsWith('0x')
    ? `${clean.slice(0, 6)}…${clean.slice(-4)}`
    : `${clean.slice(0, 4)}…${clean.slice(-4)}`;
}

function initialsFor(label: string): string {
  const clean = label.replace(/^@+/, '').trim();
  if (!clean) return '?';
  if (/^0x/i.test(clean)) return clean.slice(2, 4).toUpperCase();
  const parts = clean.split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return clean.slice(0, 2).toUpperCase();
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

export interface RoomPeer {
  id: string;
  address?: string;
  label?: string;
  trackId?: string;
}

export interface Props {
  isOpen: boolean;
  initialTab: 'versions' | 'live';
  songId: string;
  userAddress?: string | null;
  activeBranch: string;
  onBranchChange: (name: string) => void;
  onLiveStatusChange: (connected: boolean, peerCount: number) => void;
  onSaved: () => Promise<void>;
  onClose: () => void;
}

const SNAPSHOTS_PER_PAGE = 4;
const MEMBERS_PER_PAGE = 4;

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
          name,
          headId: typeof obj.headId === 'string' ? obj.headId : typeof obj.head === 'string' ? obj.head : null,
          active: Boolean(obj.active || obj.isCurrent),
          updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : undefined,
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
}) => {
  const commits = useDawStore((s) => s.commits);
  const canRevertLast = useDawStore((s) => s.past.length > 0);
  const revertLastChange = useDawStore((s) => s.revertLastChange);
  const revertAllChanges = useDawStore((s) => s.revertAllChanges);
  const restoreSession = useDawStore((s) => s.restoreSession);

  const [tab, setTab] = useState<'versions' | 'live'>(initialTab);
  const [branches, setBranches] = useState<BranchItem[]>([{ name: 'main', active: true }]);
  const [dagSnapshots, setDagSnapshots] = useState<Commit[]>([]);
  const [newBranchName, setNewBranchName] = useState('');
  const [snapshotNote, setSnapshotNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [snapPage, setSnapPage] = useState(0);

  // Live collab state
  const [connected, setConnected] = useState(false);
  const [roomId, setRoomId] = useState<string | null>(null);
  const [roomRole, setRoomRole] = useState<'owner' | 'editor' | 'viewer' | null>(null);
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
  const lastUpdateSeqRef = useRef(0);

  useEffect(() => {
    if (isOpen) {
      setTab(initialTab);
    }
  }, [isOpen, initialTab]);

  // Load DAG branches + snapshots when Versions tab opens
  const refreshDag = useCallback(async () => {
    if (!songId) return;
    try {
      const [brRes, snRes] = await Promise.allSettled([
        editingClient.dagBranches(songId),
        editingClient.dagSnapshots(songId),
      ]);
      if (brRes.status === 'fulfilled') {
        const list = parseBranches(brRes.value, activeBranch);
        setBranches(list);
        const current =
          typeof brRes.value?.activeBranch === 'string'
            ? brRes.value.activeBranch
            : list.find((b) => b.active)?.name;
        if (current) onBranchChange(current);
      }
      if (snRes.status === 'fulfilled') {
        const rawSnaps = Array.isArray(snRes.value?.snapshots) ? snRes.value.snapshots : [];
        const normalized: Commit[] = rawSnaps
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .map((item) => ({
            id: String(item.id ?? item.hash ?? crypto.randomUUID()),
            song_id: songId,
            user_address: String(item.userAddress ?? item.author ?? userAddress ?? ''),
            parent_commit_id: typeof item.parentId === 'string' ? item.parentId : null,
            message: String(item.message ?? item.label ?? 'Snapshot'),
            created_at: String(item.createdAt ?? item.created_at ?? new Date().toISOString()),
            timeline_snapshot:
              item.snapshot && typeof item.snapshot === 'object'
                ? (item.snapshot as Commit['timeline_snapshot'])
                : undefined,
          }));
        setDagSnapshots(normalized);
      }
    } catch {
      // Non-fatal: store commits remain visible
    }
  }, [songId, activeBranch, userAddress, onBranchChange]);

  const refreshRoom = useCallback(async () => {
    if (!songId || !userAddress) return;
    try {
      const [memRes, presRes] = await Promise.allSettled([
        roomsClient.listMembers(songId),
        roomsClient.getPresence(songId),
      ]);
      if (memRes.status === 'fulfilled') {
        const fetchedRole = memRes.value?.role;
        if (fetchedRole === 'owner' || fetchedRole === 'editor' || fetchedRole === 'viewer') {
          setRoomRole(fetchedRole);
        }
        const raw = Array.isArray(memRes.value?.members) ? memRes.value.members : [];
        setMembers(
          raw
            .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
            .map((m) => ({
              address: String(m.user_address ?? m.userAddress ?? m.address ?? ''),
              nickname: typeof m.nickname === 'string' && m.nickname.trim() ? m.nickname.trim() : null,
              avatar: typeof m.avatar === 'string' && m.avatar.trim() ? m.avatar.trim() : null,
              role: (m.role === 'owner' || m.role === 'viewer' ? m.role : 'editor') as RoomMember['role'],
            }))
            .filter((m) => Boolean(m.address)),
        );
      }
      if (presRes.status === 'fulfilled') {
        const raw = Array.isArray(presRes.value?.presence) ? presRes.value.presence : [];
        const list: RoomPeer[] = raw.map((p, idx) => ({
          id: String(p.clientId || p.userAddress || `peer-${idx}`),
          address: p.userAddress,
          label: p.displayName || (p.userAddress ? p.userAddress.slice(0, 10) : `Peer ${idx + 1}`),
          trackId: p.trackId ?? undefined,
        }));
        setPeers(list);
        onLiveStatusChange(connected, Math.max(connected ? 1 : 0, presRes.value?.connectedPeers ?? list.length));
      }
    } catch {
      // Non-fatal room poll
    }
  }, [songId, userAddress, connected, onLiveStatusChange]);

  useEffect(() => {
    if (!isOpen) return;
    if (tab === 'versions') void refreshDag();
    if (tab === 'live') void refreshRoom();
  }, [isOpen, tab, refreshDag, refreshRoom]);

  // Background presence + Loro CRDT update sync while Live room is connected
  useEffect(() => {
    if (!connected || !songId) return;
    let active = true;

    const tick = async () => {
      if (!active) return;
      const st = useDawStore.getState();
      dawDoc.syncFromProjectState({
        songId,
        bpm: st.bpm,
        tracks: st.tracks,
        masterEq: st.masterEq,
        sectionEdits: st.sectionEdits,
        automationLanes: st.automationLanes,
        modRoutes: st.modRoutes,
      });
      await roomsClient
        .pushPresence(songId, {
          clientId: dawDoc.peer,
          displayName: userAddress ? userAddress.slice(0, 10) : undefined,
          trackId: st.selectedTrackId,
          cursorSec: st.playhead,
          playing: st.isPlaying,
          bpm: st.bpm,
        })
        .catch(() => {});

      const pulled = await roomsClient.pullUpdates(songId, lastUpdateSeqRef.current).catch(() => null);
      if (pulled && Array.isArray(pulled.updates) && pulled.updates.length > 0) {
        for (const item of pulled.updates) {
          if (typeof item.seq === 'number' && item.seq > lastUpdateSeqRef.current) {
            lastUpdateSeqRef.current = item.seq;
          }
          if (item.clientId !== dawDoc.peer && typeof item.updateB64 === 'string' && item.updateB64) {
            try {
              const binary = atob(item.updateB64);
              const bytes = new Uint8Array(binary.length);
              for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
              const decoded = JSON.parse(new TextDecoder().decode(bytes));
              if (Array.isArray(decoded)) dawDoc.importUpdates(decoded);
            } catch {}
          }
        }
      }
      await refreshRoom();
    };

    const unsubDoc = dawDoc.subscribe((ops) => {
      if (!connected || ops.length === 0) return;
      const bytes = new TextEncoder().encode(JSON.stringify(ops));
      let binary = '';
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      void roomsClient.pushUpdates(songId, { clientId: dawDoc.peer, updateB64: btoa(binary) }).catch(() => {});
    });

    void tick();
    const timer = setInterval(() => void tick(), 4000);
    return () => {
      active = false;
      clearInterval(timer);
      unsubDoc();
    };
  }, [connected, songId, userAddress, refreshRoom]);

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

  const totalSnapPages = Math.max(1, Math.ceil(allSnapshots.length / SNAPSHOTS_PER_PAGE));
  const clampedSnapPage = Math.min(snapPage, totalSnapPages - 1);
  const visibleSnapshots = allSnapshots.slice(
    clampedSnapPage * SNAPSHOTS_PER_PAGE,
    (clampedSnapPage + 1) * SNAPSHOTS_PER_PAGE,
  );

  const totalMemberPages = Math.max(1, Math.ceil(members.length / MEMBERS_PER_PAGE));
  const clampedMemberPage = Math.min(memberPage, totalMemberPages - 1);
  const visibleMembers = members.slice(
    clampedMemberPage * MEMBERS_PER_PAGE,
    (clampedMemberPage + 1) * MEMBERS_PER_PAGE,
  );

  const handleCreateBranch = async () => {
    const clean = newBranchName.trim().toLowerCase().replace(/[^a-z0-9-_]/g, '-');
    if (!clean) {
      toast.error('Enter a branch name');
      return;
    }
    setBusy(true);
    try {
      await editingClient.dagCreateBranch(songId, { name: clean, activate: true });
      onBranchChange(clean);
      setNewBranchName('');
      toast.success(`Switched to branch ${clean}`);
      await refreshDag();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create branch');
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchBranch = async (name: string) => {
    if (name === activeBranch) return;
    setBusy(true);
    try {
      await editingClient.dagSwitchBranch(songId, { branchName: name });
      onBranchChange(name);
      toast.success(`Switched to ${name}`);
      await refreshDag();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not switch branch');
    } finally {
      setBusy(false);
    }
  };

  const handleMergeIntoMain = async (sourceBranch: string) => {
    if (sourceBranch === 'main') return;
    setBusy(true);
    try {
      await editingClient.dagMergeBranch(songId, { sourceBranchName: sourceBranch, targetBranchName: 'main' });
      onBranchChange('main');
      toast.success(`Merged ${sourceBranch} into main`);
      await refreshDag();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not merge branch');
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
      const snapshot = {
        tracks: st.tracks,
        bpm: st.bpm,
        duration: st.duration,
        originals: st.originals,
        sectionEdits: st.sectionEdits,
        masterEq: st.masterEq,
        automationLanes: st.automationLanes,
      };
      const res = await commitSnapshot({ songId, userAddress, message: msg, snapshot }, userAddress);
      if (!res.ok) throw new Error('Failed to save snapshot');
      await editingClient.dagSnapshot(songId, { branchName: activeBranch, message: msg, state: snapshot }).catch(() => {});
      setSnapshotNote('');
      toast.success('Snapshot saved');
      await onSaved();
      await refreshDag();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save snapshot');
    } finally {
      setBusy(false);
    }
  };

  const handleRevertLast = async () => {
    setBusy(true);
    try {
      const undone = revertLastChange();
      await editingClient.dagRevertLast(songId, { branchName: activeBranch }).catch(() => {});
      if (undone) {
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
      await editingClient.dagRevertAll(songId, { branchName: activeBranch }).catch(() => {});
      toast.success('Reverted all changes to original');
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Revert failed');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleLive = async () => {
    if (connected) {
      setConnected(false);
      setRoomId(null);
      setRoomRole(null);
      onLiveStatusChange(false, 0);
      toast.message('Disconnected from Live room');
      return;
    }
    setBusy(true);
    try {
      const ticket = await roomsClient.ticket(songId);
      setRoomId(ticket.songId);
      setRoomRole(ticket.role);
      setConnected(true);
      onLiveStatusChange(true, Math.max(1, peers.length));
      toast.success(`Live room active (${ticket.role})`);
      await refreshRoom();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not start Live room');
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
    // Skip re-querying immediately after the user picked a suggestion from the list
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
        .catch(() => {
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
      toast.error('Enter a collaborator wallet or username');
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
      await refreshRoom();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not add collaborator');
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveMember = async (address: string) => {
    setBusy(true);
    try {
      await roomsClient.removeMember(songId, address);
      toast.success('Collaborator removed');
      await refreshRoom();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not remove collaborator');
    } finally {
      setBusy(false);
    }
  };

  const handleCopyRoomLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      toast.success('Session link copied');
    } catch {
      toast.error('Could not copy link');
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={tab === 'versions' ? 'VERSIONS & BRANCHES' : 'LIVE COLLAB ROOM'}
      size="md"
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
            <span>VERSIONS</span>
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
          <div className="c1-modal-section">
            <div className="c1-branch-strip">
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
                  placeholder="New branch (e.g. club-mix)…"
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

            <div className="c1-inline-form">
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

            <div className="c1-list-card">
              <div className="c1-list-head">
                <span>SNAPSHOTS ({allSnapshots.length})</span>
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
                      <button
                        type="button"
                        className="c1-btn c1-btn-xs c1-btn-cyan"
                        disabled={busy || !item.timeline_snapshot}
                        onClick={() => {
                          restoreSession([item], true);
                          toast.success('Snapshot restored');
                          onClose();
                        }}
                      >
                        RESTORE
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="c1-revert-bar">
              <button
                type="button"
                className="c1-btn c1-btn-sm c1-btn-amber"
                disabled={busy || !canRevertLast}
                onClick={() => void handleRevertLast()}
              >
                <Undo2 size={12} />
                <span>REVERT LAST</span>
              </button>
              <button
                type="button"
                className="c1-btn c1-btn-sm c1-btn-danger"
                disabled={busy}
                onClick={() => void handleRevertAll()}
              >
                <RotateCcw size={12} />
                <span>REVERT ALL</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="c1-modal-section">
            <div className="c1-live-banner">
              <div className="c1-live-status">
                <span className={`c1-dot-live ${connected ? 'is-on' : 'is-off'}`} />
                <div>
                  <div className="c1-live-title">
                    {connected ? `CONNECTED · ${(roomRole || 'editor').toUpperCase()}` : 'OFFLINE'}
                  </div>
                  <div className="c1-live-sub">
                    {roomId ? `Room ${roomId}` : 'Start a live session to sync edits with collaborators'}
                  </div>
                </div>
              </div>
              <div className="c1-live-actions">
                <button
                  type="button"
                  className="c1-btn c1-btn-sm"
                  onClick={() => void handleCopyRoomLink()}
                  aria-label="Copy session link"
                >
                  <Copy size={11} />
                  <span>LINK</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className={`c1-btn c1-btn-sm ${connected ? 'c1-btn-danger' : 'c1-btn-green'}`}
                  onClick={() => void handleToggleLive()}
                >
                  {connected ? 'LEAVE' : 'GO LIVE'}
                </button>
              </div>
            </div>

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
                  placeholder="Collaborator wallet or handle…"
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
                <button
                  type="button"
                  className={`c1-btn c1-btn-sm ${inviteRole === 'editor' ? 'c1-btn-cyan' : ''}`}
                  onClick={() => setInviteRole((r) => (r === 'editor' ? 'viewer' : 'editor'))}
                >
                  {inviteRole.toUpperCase()}
                </button>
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
                  <Users size={11} /> MEMBERS ({members.length}) · ONLINE ({peers.length})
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
                  {connected ? 'Room is active. Invite collaborators above.' : 'No collaborators added yet.'}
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
                        <div className="c1-list-row-lead" title={member.address}>
                          <UserAvatar avatar={member.avatar} label={member.nickname || member.address} />
                          <div className="c1-list-row-info">
                            <span className="c1-list-row-title">
                              {isOnline && <Check size={10} />} {label}
                            </span>
                            <span className="c1-list-row-meta">{meta}</span>
                          </div>
                        </div>
                        {member.role !== 'owner' && (!roomRole || roomRole === 'owner') && (
                          <button
                            type="button"
                            className="c1-btn c1-btn-xs c1-btn-danger"
                            disabled={busy}
                            onClick={() => void handleRemoveMember(member.address)}
                            aria-label={`Remove ${label}`}
                          >
                            <Trash2 size={10} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
};
