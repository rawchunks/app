import React, { useCallback, useState } from 'react';
import { toast } from 'sonner';
import { sanitizeUiError } from '@/lib/api/errors';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { commit } from '@/lib/api/editing';
import { editingClient } from '@/lib/daw/client';
import { dawDoc, syncStoreToLoro, useDawStore } from '@/lib/daw/store';
import { shortcutLabel } from '@/lib/daw/shortcuts';

export interface Props {
  isOpen: boolean;
  onClose: () => void;
  songId: string;
  activeBranch?: string;
  userAddress?: string | null;
  message: string;
  onMessageChange: (value: string) => void;
  onSaved: () => Promise<void>;
}

export const Commit: React.FC<Props> = ({
  isOpen,
  onClose,
  songId,
  activeBranch = 'main',
  userAddress,
  message,
  onMessageChange,
  onSaved,
}) => {
  const [saving, setSaving] = useState(false);

  const handleSave = useCallback(async () => {
    const cleanMsg = message.trim();
    if (!cleanMsg) {
      toast.error('Add a short description first');
      return;
    }
    if (!userAddress) {
      toast.error('Sign in to save snapshots');
      return;
    }
    setSaving(true);
    try {
      const st = useDawStore.getState();
      const serializableTracks = st.tracks.map((t) => ({
        ...t,
        clips: t.clips.map(({ buffer: _buf, ...clip }) => clip),
      }));
      const snapshot = {
        tracks: serializableTracks,
        bpm: st.bpm,
        duration: st.duration,
        timeSignature: st.timeSignature,
        originals: st.originals,
        sectionEdits: st.sectionEdits,
        automationLanes: st.automationLanes,
        modRoutes: st.modRoutes,
        auxReturns: st.auxReturns,
        auxBuses: st.auxBuses,
        tempoMap: st.tempoMap,
        meterMap: st.meterMap,
        markers: st.markers,
        vcaGroups: st.vcaGroups,
        modMacros: st.modMacros,
        modSources: st.modSources,
        globalModRoutes: st.globalModRoutes,
      };

      syncStoreToLoro('local:commit', true);
      const loroSnapshotB64 = dawDoc.exportLoroSnapshotBase64();
      const loroFrontier = dawDoc.getLoroFrontiers();

      const res = await commit(
        {
          songId,
          userAddress,
          message: cleanMsg,
          snapshot,
        },
        userAddress,
      );
      if (!res.ok) throw new Error('Failed to create snapshot');

      await editingClient
        .dagSnapshot(songId, {
          branchName: activeBranch,
          message: cleanMsg,
          state: snapshot,
          loroSnapshotB64,
          loroFrontier,
          provenance: 'human',
        })
        .catch((err) => {
          console.warn('[commit] DAG snapshot sync failed:', err);
        });

      toast.success('Snapshot saved');
      onClose();
      onMessageChange('');
      await onSaved();
    } catch (err: unknown) {
      toast.error(sanitizeUiError(err, 'Could not save snapshot'));
    } finally {
      setSaving(false);
    }
  }, [message, userAddress, songId, activeBranch, onClose, onMessageChange, onSaved]);

  return (
    <Modal
      guideOwner="commit"
      guideAnchor="history.snapshot-note"
      guideDraft
      isOpen={isOpen}
      onClose={onClose}
      title="SAVE SNAPSHOT"
      size="sm"
    >
      <div className="editor-modal-body">
        <textarea
          value={message}
          onChange={(e) => onMessageChange(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSave();
            }
          }}
          placeholder="Describe this version (e.g. Locked chorus vocal pocket and bassline)..."
          rows={3}
          className="editor-modal-textarea"
        />
        <div className="modal-footer-row editor-modal-actions">
          <Button size="sm" variant="ghost" onClick={onClose} disabled={saving}>
            CANCEL
          </Button>
          <Button size="sm" variant="primary" onClick={() => void handleSave()} disabled={saving}>
            {saving ? 'SAVING…' : `SAVE (${shortcutLabel('Enter')})`}
          </Button>
        </div>
      </div>
    </Modal>
  );
};
