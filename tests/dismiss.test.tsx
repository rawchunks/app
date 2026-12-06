// @vitest-environment jsdom
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Modal } from '../src/components/ui/modal';
import { Popover } from '../src/components/ui/popover';

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event('resize'));
}

function stubElementRects() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 100,
    y: 100,
    top: 100,
    left: 100,
    right: 220,
    bottom: 132,
    width: 120,
    height: 32,
    toJSON: () => ({}),
  });
}

describe('Smart outside-close for Modal and Popover', () => {
  afterEach(() => {
    cleanup();
    setViewportWidth(1440);
    vi.restoreAllMocks();
  });

  it('closes Modal on backdrop click without bubbling through React portal into clickable ancestor', () => {
    const parentRowClick = vi.fn();
    const otherAction = vi.fn();

    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <div>
          <div role="button" tabIndex={0} onClick={parentRowClick}>
            <span>Song Row</span>
            <Modal isOpen={open} onClose={() => setOpen(false)} title="Track Inspector">
              <button type="button">Inner Button</button>
            </Modal>
          </div>
          <button type="button" onClick={otherAction}>
            Other Trigger
          </button>
        </div>
      );
    }

    render(<Harness />);
    expect(screen.getByRole('dialog')).toBeTruthy();

    const overlay = document.querySelector('.modal-overlay') as HTMLElement;
    expect(overlay).toBeTruthy();

    fireEvent.pointerDown(overlay);
    fireEvent.mouseDown(overlay);
    fireEvent.pointerUp(overlay);
    fireEvent.mouseUp(overlay);
    fireEvent.click(overlay);

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(parentRowClick).toHaveBeenCalledTimes(0);
    expect(otherAction).toHaveBeenCalledTimes(0);
  });

  it('does not close Modal when dragging pointer out from modal content onto the overlay', () => {
    const onClose = vi.fn();
    render(
      <Modal isOpen onClose={onClose} title="Edit Song">
        <input aria-label="Song title" defaultValue="Test Track" />
      </Modal>,
    );

    const overlay = document.querySelector('.modal-overlay') as HTMLElement;
    const input = screen.getByLabelText('Song title');

    // Press inside content, drag and release on overlay -> browser dispatches click on overlay
    fireEvent.pointerDown(input);
    fireEvent.mouseDown(input);
    fireEvent.pointerUp(overlay);
    fireEvent.mouseUp(overlay);
    fireEvent.click(overlay);

    expect(onClose).toHaveBeenCalledTimes(0);

    // Subsequent clean click directly on overlay closes normally
    fireEvent.pointerDown(overlay);
    fireEvent.mouseDown(overlay);
    fireEvent.click(overlay);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('dismisses floating Popover on outside click over another button without triggering that button', () => {
    const otherModalTrigger = vi.fn();

    function Harness() {
      const [open, setOpen] = useState(true);
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      return (
        <div>
          <button ref={triggerRef} type="button" onClick={() => setOpen((v) => !v)}>
            Sort
          </button>
          <button type="button" onClick={otherModalTrigger}>
            Open Other Modal
          </button>
          <Popover open={open} onClose={() => setOpen(false)} anchorRef={triggerRef} ariaLabel="Sort menu">
            <button type="button">Recent</button>
          </Popover>
        </div>
      );
    }

    setViewportWidth(1440);
    stubElementRects();
    render(<Harness />);
    expect(screen.getByRole('menu', { name: 'Sort menu' })).toBeTruthy();

    const otherBtn = screen.getByRole('button', { name: 'Open Other Modal' });

    // Full browser pointer sequence directly on another clickable button while popover is open
    fireEvent.pointerDown(otherBtn);
    fireEvent.mouseDown(otherBtn);
    fireEvent.pointerUp(otherBtn);
    fireEvent.mouseUp(otherBtn);
    fireEvent.click(otherBtn);

    expect(screen.queryByRole('menu', { name: 'Sort menu' })).toBeNull();
    expect(otherModalTrigger).toHaveBeenCalledTimes(0);

    // Next click after dismissal works normally
    fireEvent.click(otherBtn);
    expect(otherModalTrigger).toHaveBeenCalledTimes(1);
  });

  it('dismisses mobile bottom-sheet Popover on backdrop tap without click-through or re-opening trigger', () => {
    const parentCardClick = vi.fn();
    const triggerClick = vi.fn();

    function Harness() {
      const [open, setOpen] = useState(true);
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      return (
        <div role="button" tabIndex={0} onClick={parentCardClick}>
          <button
            ref={triggerRef}
            type="button"
            onClick={() => {
              triggerClick();
              setOpen((v) => !v);
            }}
          >
            Collections
          </button>
          <Popover
            open={open}
            onClose={() => setOpen(false)}
            anchorRef={triggerRef}
            mobileSheet
            sheetTitle="COLLECTIONS"
            role="listbox"
            ariaLabel="Collections"
          >
            <button type="button" role="option" aria-selected="true">
              ALL DRAFTS
            </button>
          </Popover>
        </div>
      );
    }

    setViewportWidth(375);
    render(<Harness />);
    expect(screen.getByRole('listbox', { name: 'Collections' })).toBeTruthy();

    const backdrop = document.querySelector('.popover-sheet-backdrop') as HTMLElement;
    expect(backdrop).toBeTruthy();

    // Pressing on the backdrop must keep backdrop mounted until click so click never falls through
    fireEvent.pointerDown(backdrop);
    expect(document.querySelector('.popover-sheet-backdrop')).toBeTruthy();

    fireEvent.mouseDown(backdrop);
    fireEvent.pointerUp(backdrop);
    fireEvent.mouseUp(backdrop);
    fireEvent.click(backdrop);

    expect(screen.queryByRole('listbox', { name: 'Collections' })).toBeNull();
    expect(parentCardClick).toHaveBeenCalledTimes(0);
    expect(triggerClick).toHaveBeenCalledTimes(0);
  });

  it('closes only an open Popover inside a Modal when clicking the modal overlay', () => {
    function Harness() {
      const [modalOpen, setModalOpen] = useState(true);
      const [menuOpen, setMenuOpen] = useState(true);
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      return (
        <Modal isOpen={modalOpen} onClose={() => setModalOpen(false)} title="Details">
          <button ref={triggerRef} type="button" onClick={() => setMenuOpen((v) => !v)}>
            Options
          </button>
          <Popover open={menuOpen} onClose={() => setMenuOpen(false)} anchorRef={triggerRef} ariaLabel="Options menu">
            <button type="button">Item 1</button>
          </Popover>
        </Modal>
      );
    }

    setViewportWidth(1440);
    stubElementRects();
    render(<Harness />);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByRole('menu', { name: 'Options menu' })).toBeTruthy();

    const overlay = document.querySelector('.modal-overlay') as HTMLElement;
    fireEvent.pointerDown(overlay);
    fireEvent.mouseDown(overlay);
    fireEvent.pointerUp(overlay);
    fireEvent.mouseUp(overlay);
    fireEvent.click(overlay);

    // Popover closed, Modal stays open
    expect(screen.queryByRole('menu', { name: 'Options menu' })).toBeNull();
    expect(screen.getByRole('dialog')).toBeTruthy();

    // Second click on overlay closes Modal
    fireEvent.pointerDown(overlay);
    fireEvent.mouseDown(overlay);
    fireEvent.click(overlay);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('toggles a floating Popover closed cleanly when clicking its own trigger button on Desktop', () => {
    function Harness() {
      const [open, setOpen] = useState(true);
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      return (
        <div>
          <button ref={triggerRef} type="button" onClick={() => setOpen((v) => !v)}>
            Sort
          </button>
          <Popover open={open} onClose={() => setOpen(false)} anchorRef={triggerRef} ariaLabel="Sort menu">
            <button type="button">Recent</button>
          </Popover>
        </div>
      );
    }

    setViewportWidth(1440);
    stubElementRects();
    render(<Harness />);
    expect(screen.getByRole('menu', { name: 'Sort menu' })).toBeTruthy();

    const trigger = screen.getByRole('button', { name: 'Sort' });
    fireEvent.pointerDown(trigger);
    fireEvent.mouseDown(trigger);
    fireEvent.pointerUp(trigger);
    fireEvent.mouseUp(trigger);
    fireEvent.click(trigger);

    expect(screen.queryByRole('menu', { name: 'Sort menu' })).toBeNull();
  });
});
