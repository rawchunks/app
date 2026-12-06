import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { Button } from './button';
import { Tooltip } from './tooltip';
import { useTrap } from '@/hooks/use-trap';
import { ownEscape } from '@/lib/dom/escape';

const MODAL_INITIAL_FOCUS_SELECTOR =
  'textarea:not(:disabled), input:not(:disabled):not([type="file"]), select:not(:disabled), button:not(:disabled), a[href], [tabindex="0"]';

const MODAL_TRAP_SELECTOR =
  'button:not(:disabled), a[href], input:not(:disabled):not([type="file"]), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]';

const MODAL_YIELD_SELECTORS = ['.popover-floating', '.popover-sheet'] as const;

export interface Props {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  headerMeta?: React.ReactNode;
  children: React.ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  role?: 'dialog' | 'alertdialog';
  dismissible?: boolean;
  className?: string;
  keepMounted?: boolean;
  guideOwner?: string;
  guideAnchor?: string;
  guideEntity?: string;
  guideDraft?: boolean;
  guideDraftValue?: string;
}

export const Modal: React.FC<Props> = ({
  isOpen,
  onClose,
  title,
  headerMeta,
  children,
  size = 'md',
  role = 'dialog',
  dismissible = true,
  className = '',
  keepMounted = false,
  guideOwner,
  guideAnchor,
  guideEntity,
  guideDraft = false,
  guideDraftValue,
}) => {
  const titleId = useId();
  const overlayRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;
  const [dirty, setDirty] = useState(false);
  const draftBaseline = useRef<string | undefined>(undefined);
  const draftOpen = useRef(false);
  const hadPointerDownRef = useRef(false);
  const pointerStartedOnOverlayRef = useRef(false);
  if (isOpen && !draftOpen.current) draftBaseline.current = guideDraftValue;
  draftOpen.current = isOpen;
  const valueChanged = guideDraftValue !== undefined && draftBaseline.current !== guideDraftValue;

  useTrap({
    active: isOpen,
    containerRef: overlayRef,
    topSelector: '.modal-overlay:not([aria-hidden="true"])',
    preferredRootSelector: '.modal-body-wrap',
    initialFocusSelector: MODAL_INITIAL_FOCUS_SELECTOR,
    focusSelector: MODAL_TRAP_SELECTOR,
    yieldToSelectors: MODAL_YIELD_SELECTORS,
  });

  useEffect(() => {
    if (!isOpen) {
      setDirty(false);
      hadPointerDownRef.current = false;
      pointerStartedOnOverlayRef.current = false;
      return;
    }
    return ownEscape(() => {
      if (dismissibleRef.current) closeRef.current();
    }, 20);
  }, [isOpen]);

  if (!isOpen && !keepMounted) return null;

  return createPortal(
    <div
      className="modal-overlay"
      ref={overlayRef}
      data-guide-owner={guideOwner}
      data-guide-entity={guideEntity}
      data-guide-dirty={guideDraft && (dirty || valueChanged) ? 'true' : undefined}
      aria-hidden={!isOpen || undefined}
      inert={!isOpen}
      onPointerDownCapture={(e) => {
        hadPointerDownRef.current = true;
        pointerStartedOnOverlayRef.current = e.target === e.currentTarget;
      }}
      onMouseDownCapture={(e) => {
        if (!hadPointerDownRef.current) {
          hadPointerDownRef.current = true;
          pointerStartedOnOverlayRef.current = e.target === e.currentTarget;
        }
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onTouchEnd={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        const startedOnOverlay = !hadPointerDownRef.current || pointerStartedOnOverlayRef.current;
        hadPointerDownRef.current = false;
        pointerStartedOnOverlayRef.current = false;
        if (dismissible && e.target === e.currentTarget && startedOnOverlay) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div
        className={`modal-container modal-size-${size} ${className}`.trim()}
        role={role}
        aria-modal={isOpen || undefined}
        aria-labelledby={titleId}
        data-guide={guideAnchor}
        onChangeCapture={() => { if (guideDraft) setDirty(true); }}
        onClickCapture={(event) => { if (guideDraft && (event.target as HTMLElement).closest('[data-guide-draft-action]')) setDirty(true); }}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          hadPointerDownRef.current = false;
          pointerStartedOnOverlayRef.current = false;
          e.stopPropagation();
        }}
      >
        <div className="modal-inner-card">
          <div className={`modal-header-row ${headerMeta ? 'has-header-meta' : ''}`.trim()}>
            <h3 id={titleId} className="modal-title-text">{title}</h3>
            {headerMeta && <div className="modal-header-meta">{headerMeta}</div>}
            {dismissible && (
              <Tooltip title="Close" shortcut="ESC" position="bottom">
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={onClose}
                  aria-label="Close modal"
                >
                  <X size={14} />
                </Button>
              </Tooltip>
            )}
          </div>
          <div className="modal-body-wrap">{children}</div>
        </div>
      </div>
      <div
        data-guide-overlay-host
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          hadPointerDownRef.current = false;
          pointerStartedOnOverlayRef.current = false;
          event.stopPropagation();
        }}
      />
    </div>,
    document.body,
  );
};
