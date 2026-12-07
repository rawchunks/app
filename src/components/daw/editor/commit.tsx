import React, { useCallback } from 'react';
import { toast } from 'sonner';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { commit } from '@/lib/api/editing';
import { useDawStore } from '@/lib/daw/store';
import { shortcutLabel } from '@/lib/daw/shortcuts';

export interface Props {
  isOpen: boolean;
  onClose: () => void;
  songId: string;
  userAddress?: string | null;
  message: string;
  onMessageChange: (value: string) => void;
  onSaved: () => Promise<void>;
}

export const Commit: React.FC<Props> = ({
  isOpen,
  onClose,
  songId,
  userAddress,
  message,
  onMessageChange,
  onSaved,
}) => {
  const handleSave = useCallback(async () => {
    if (!message.trim()) {
      toast.error('Add a short description first');
      return;
    }
    if (!userAddress) {
      toast.error('Sign in to save snapshots');
      return;
    }
    try {
      const st = useDawStore.getState();
      const res = await commit(
        {
          songId,
          userAddress,
          message,
          snapshot: {
            tracks: st.tracks,
            bpm: st.bpm,
            duration: st.duration,
            originals: st.originals,
            sectionEdits: st.sectionEdits,
          },
        },
        userAddress,
      );
      if (!res.ok) throw new Error('Failed to create commit');
      toast.success('Snapshot saved');
      onClose();
      onMessageChange('');
      await onSaved();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Could not save snapshot');
    }
  }, [message, userAddress, songId, onClose, onMessageChange, onSaved]);

  return (
    <Modal
      guideOwner="commit"
      guideAnchor="history.snapshot-note"
      guideDraft
      isOpen={isOpen}
      onClose={onClose}
      title="COMMIT"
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
          placeholder="Enter snapshot description (e.g., Added vocal harmony and bassline)..."
          rows={3}
          className="editor-modal-textarea"
        />
        <div className="modal-footer-row editor-modal-actions">
          <Button size="sm" variant="ghost" onClick={onClose}>
            CANCEL
          </Button>
          <Button size="sm" variant="primary" onClick={() => void handleSave()}>
            SAVE ({shortcutLabel('S')})
          </Button>
        </div>
      </div>
    </Modal>
  );
};
