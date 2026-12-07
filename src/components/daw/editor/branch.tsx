import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { commit as commitSnapshot } from '@/lib/api/editing';
import { editingClient, roomsClient } from '@/lib/daw/client';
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
  role: 'owner' | 'editor' | 'viewer';
}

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
  const [memberPage, setMemberPage] = useState(0);
  const lastUpdateIdRef = useRef('0-0');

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
    if (!songId) return;
    try {
      const [memRes, presRes] = await Promise.allSettled([
        roomsClient.listMembers(songId),
        roomsClient.getPresence(songId),
      ]);
      if (memRes.status === 'fulfilled') {
        const raw = Array.isArray(memRes.value?.members) ? memRes.value.members : [];
        setMembers(
          raw
            .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
            .map((m) => ({
              address: String(m.address ?? m.userAddress ?? ''),
              role: (m.role === 'owner' || m.role === 'viewer' ? m.role : 'editor') as RoomMember['role'],
            }))
            .filter((m) => Boolean(m.address)),
        );
      }
      if (presRes.status === 'fulfilled') {
        const raw = Array.isArray(presRes.value?.peers) ? presRes.value.peers : [];
        const list: RoomPeer[] = raw
          .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
          .map((p, idx) => ({
            id: String(p.id ?? p.peerId ?? `peer-${idx}`),
            address: typeof p.address === 'string' ? p.address : undefined,
            label: typeof p.label === 'string' ? p.label : typeof p.address === 'string' ? p.address.slice(0, 10) : `Peer ${idx + 1}`,
            trackId: typeof p.trackId === 'string' ? p.trackId : undefined,
          }));
        setPeers(list);
        onLiveStatusChange(connected, Math.max(connected ? 1 : 0, list.length));
      }
    } catch {
      // Non-fatal room poll
    }
  }, [songId, connected, onLiveStatusChange]);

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
          peerId: dawDoc.peer,
          address: userAddress ?? 'guest',
          trackId: st.selectedTrackId,
          playhead: st.playhead,
          playing: st.isPlaying,
        })
        .catch(() => {});

      const pulled = await roomsClient.pullUpdates(songId, lastUpdateIdRef.current).catch(() => null);
      if (pulled && Array.isArray(pulled.updates) && pulled.updates.length > 0) {
        const latest = pulled.updates[pulled.updates.length - 1];
        if (typeof latest?.id === 'string') {
          lastUpdateIdRef.current = latest.id;
        }
      }
      await refreshRoom();
    };

    const unsubDoc = dawDoc.subscribe((ops) => {
      if (!connected || ops.length === 0) return;
      void roomsClient.pushUpdates(songId, { peer: dawDoc.peer, ops }).catch(() => {});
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
      await editingClient.dagCreateBranch(songId, { name: clean, fromBranch: activeBranch });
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
      await editingClient.dagSwitchBranch(songId, { name });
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
      await editingClient.dagMergeBranch(songId, { source: sourceBranch, target: 'main' });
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
      await editingClient.dagSnapshot(songId, { branch: activeBranch, message: msg, snapshot }).catch(() => {});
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
      await editingClient.dagRevertLast(songId, { branch: activeBranch }).catch(() => {});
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
      await editingClient.dagRevertAll(songId, { branch: activeBranch }).catch(() => {});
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
      setRoomId(ticket.roomId);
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

  const handleInviteMember = async () => {
    const addr = inviteAddress.trim();
    if (!addr) {
      toast.error('Enter a collaborator address');
      return;
    }
    setBusy(true);
    try {
      await roomsClient.addMember(songId, addr, inviteRole);
      setInviteAddress('');
      toast.success(`Added ${addr.slice(0, 10)}… as ${inviteRole}`);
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

            <div className="c1-inline-form">
              <input
                type="text"
                className="c1-modal-input"
                value={inviteAddress}
                onChange={(e) => setInviteAddress(e.target.value)}
                placeholder="Collaborator wallet or handle…"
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
            </div>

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
                    const isOnline = peers.some((p) => p.address === member.address);
                    return (
                      <div key={member.address} className="c1-list-row">
                        <div className="c1-list-row-info">
                          <span className="c1-list-row-title">
                            {isOnline && <Check size={10} />} {member.address}
                          </span>
                          <span className="c1-list-row-meta">{member.role.toUpperCase()}</span>
                        </div>
                        {member.role !== 'owner' && (
                          <button
                            type="button"
                            className="c1-btn c1-btn-xs c1-btn-danger"
                            disabled={busy}
                            onClick={() => void handleRemoveMember(member.address)}
                            aria-label={`Remove ${member.address}`}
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
