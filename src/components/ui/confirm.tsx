import React, { useState } from 'react';
import { Modal } from './modal';
import { Button } from './button';

export interface ConfirmProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: string;
  description: React.ReactNode;
  confirmLabel?: string;
  busyLabel?: string;
  cancelLabel?: string;
  variant?: 'danger' | 'warning' | 'primary';
  busy?: boolean;
  className?: string;
}

export const Confirm: React.FC<ConfirmProps> = ({
  isOpen,
  onClose,
  onConfirm,
  title,
  description,
  confirmLabel = 'CONFIRM',
  busyLabel,
  cancelLabel = 'CANCEL',
  variant = 'danger',
  busy = false,
  className = '',
}) => {
  const [submitting, setSubmitting] = useState(false);
  const isBusy = busy || submitting;

  const handleClose = () => {
    if (!isBusy) onClose();
  };

  const handleConfirm = async () => {
    if (isBusy) return;
    setSubmitting(true);
    try {
      await onConfirm();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      title={title}
      size="sm"
      role="alertdialog"
      dismissible={!isBusy}
      className={className}
    >
      <div className="profile-modal-body">
        <p className="profile-empty-desc">{description}</p>
        <div className="profile-modal-actions">
          <Button variant="ghost" size="sm" onClick={handleClose} disabled={isBusy}>
            {cancelLabel}
          </Button>
          <Button variant={variant} size="sm" onClick={() => void handleConfirm()} disabled={isBusy}>
            {isBusy ? (busyLabel ?? `${confirmLabel}…`) : confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
};
