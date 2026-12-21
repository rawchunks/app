// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useSelect, type SelectionState } from '@/hooks/use-select';
import {
  clearViewState,
  readDashboardView,
  readWorkspaceView,
  writeDashboardView,
  writeWorkspaceView,
} from '@/lib/storage/account';
import { store, useStore } from '@/lib/store';
import type { Song, Track } from '@/lib/schema';

function makeSong(id: string): Song {
  return {
    id,
    title: `Song ${id}`,
    creator: '0x1111111111111111111111111111111111111111',
    origin: 'generated',
    tags: ['electronic'],
    public: false,
    licenses: 20,
    stream_price: 0.01,
    license_price: 5,
    duration: 120,
    url: `https://example.invalid/${id}.wav`,
  };
}

describe('useSelect multi-select & snap-scoped Select All', () => {
  let latest!: SelectionState;

  function Harness({
    initialVisible,
    initialAll,
    initialResetKey = 'all',
  }: {
    initialVisible: string[];
    initialAll: string[];
    initialResetKey?: string;
  }) {
    const [visibleIds, setVisibleIds] = useState(initialVisible);
    const [allIds, setAllIds] = useState(initialAll);
    const [resetKey, setResetKey] = useState(initialResetKey);
    const sel = useSelect({ visibleIds, allIds, resetKey });
    latest = sel;

    return (
      <div>
        <button type="button" onClick={() => setVisibleIds(['s4', 's5', 's6'])}>
          SNAP_2
        </button>
        <button type="button" onClick={() => setVisibleIds(['s1', 's2', 's3'])}>
          SNAP_1
        </button>
        <button type="button" onClick={() => setAllIds(['s1', 's3', 's4', 's5', 's6'])}>
          DROP_S2
        </button>
        <button type="button" onClick={() => setResetKey('unassigned')}>
          CHANGE_FOLDER
        </button>
        <button type="button" onClick={sel.toggleVisibleAll}>
          TOGGLE_ALL
        </button>
        {visibleIds.map((id) => {
          const gestures = sel.bindRow(id, true);
          return (
            <div
              key={id}
              data-testid={`row-${id}`}
              onClick={(e) => {
                if (gestures.consumeLongPress()) return;
                if (sel.active) sel.toggle(id, e.shiftKey);
              }}
              onContextMenu={gestures.onContextMenu}
              onPointerDown={gestures.onPointerDown}
              onPointerMove={gestures.onPointerMove}
              onPointerUp={gestures.onPointerUp}
              onPointerCancel={gestures.onPointerCancel}
            >
              {id}:{sel.isSelected(id) ? '1' : '0'}
            </div>
          );
        })}
      </div>
    );
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('activates via desktop right-click and scopes Select All to visible snap while retaining cross-snap selections', () => {
    render(
      <Harness
        initialVisible={['s1', 's2', 's3']}
        initialAll={['s1', 's2', 's3', 's4', 's5', 's6']}
      />,
    );

    expect(latest.active).toBe(false);

    // Right-click s1 on snap 1
    const row1 = screen.getByTestId('row-s1');
    const ctxEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    act(() => {
      row1.dispatchEvent(ctxEvent);
    });
    expect(ctxEvent.defaultPrevented).toBe(true);
    expect(latest.active).toBe(true);
    expect(latest.selectedCount).toBe(1);
    expect(latest.someVisibleSelected).toBe(true);
    expect(latest.allVisibleSelected).toBe(false);

    // Select All on snap 1 -> ONLY s1, s2, s3 selected (NOT s4, s5, s6)
    fireEvent.click(screen.getByText('TOGGLE_ALL'));
    expect(Array.from(latest.selectedIds).sort()).toEqual(['s1', 's2', 's3']);
    expect(latest.allVisibleSelected).toBe(true);
    expect(latest.someVisibleSelected).toBe(false);

    // Move to snap 2 -> snap 1 stays selected, snap 2 header checkbox is unchecked
    fireEvent.click(screen.getByText('SNAP_2'));
    expect(latest.active).toBe(true);
    expect(latest.selectedCount).toBe(3);
    expect(latest.allVisibleSelected).toBe(false);
    expect(latest.someVisibleSelected).toBe(false);

    // Select All on snap 2 -> adds s4, s5, s6 while keeping s1, s2, s3
    fireEvent.click(screen.getByText('TOGGLE_ALL'));
    expect(Array.from(latest.selectedIds).sort()).toEqual(['s1', 's2', 's3', 's4', 's5', 's6']);
    expect(latest.allVisibleSelected).toBe(true);

    // Uncheck Select All on snap 2 -> removes ONLY s4, s5, s6, preserving snap 1!
    fireEvent.click(screen.getByText('TOGGLE_ALL'));
    expect(Array.from(latest.selectedIds).sort()).toEqual(['s1', 's2', 's3']);
    expect(latest.allVisibleSelected).toBe(false);
    expect(latest.selectedCount).toBe(3);

    // Prune deleted ID s2 from allIds
    fireEvent.click(screen.getByText('DROP_S2'));
    expect(Array.from(latest.selectedIds).sort()).toEqual(['s1', 's3']);

    // Escape clears selection
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(latest.active).toBe(false);
    expect(latest.selectedCount).toBe(0);
  });

  it('activates via mobile touch long-hold, suppresses trailing click, and cancels on drag > 10px', () => {
    render(
      <Harness
        initialVisible={['s1', 's2', 's3']}
        initialAll={['s1', 's2', 's3', 's4', 's5', 's6']}
      />,
    );

    const row2 = screen.getByTestId('row-s2');

    // Touch press followed by >10px swipe movement -> MUST cancel long-hold
    fireEvent.pointerDown(row2, { pointerType: 'touch', clientX: 100, clientY: 100 });
    fireEvent.pointerMove(row2, { pointerType: 'touch', clientX: 120, clientY: 100 });
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(latest.active).toBe(false);

    // Steady touch long-hold for 450ms -> selects s2 and suppresses synthetic click
    fireEvent.pointerDown(row2, { pointerType: 'touch', clientX: 100, clientY: 100 });
    act(() => {
      vi.advanceTimersByTime(450);
    });
    expect(latest.active).toBe(true);
    expect(latest.isSelected('s2')).toBe(true);

    // Trailing click after finger lift must NOT immediately deselect s2
    fireEvent.pointerUp(row2);
    fireEvent.click(row2);
    expect(latest.isSelected('s2')).toBe(true);

    // Subsequent tap toggles s2 off and exits select mode
    fireEvent.click(row2);
    expect(latest.isSelected('s2')).toBe(false);
    expect(latest.active).toBe(false);
  });

  it('supports Shift+Click range select and clears on resetKey change', () => {
    render(
      <Harness
        initialVisible={['s1', 's2', 's3']}
        initialAll={['s1', 's2', 's3']}
      />,
    );

    fireEvent.contextMenu(screen.getByTestId('row-s1'));
    expect(Array.from(latest.selectedIds)).toEqual(['s1']);

    fireEvent.click(screen.getByTestId('row-s3'), { shiftKey: true });
    expect(Array.from(latest.selectedIds).sort()).toEqual(['s1', 's2', 's3']);

    fireEvent.click(screen.getByText('CHANGE_FOLDER'));
    expect(latest.active).toBe(false);
    expect(latest.selectedCount).toBe(0);
  });
});

describe('workspace & dashboard session view persistence', () => {
  const addrA = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const addrB = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    sessionStorage.clear();
  });

  it('persists workspace & dashboard selection per account and clears on clearViewState', () => {
    writeWorkspaceView(addrA, {
      folder: 'album:alb-1',
      sort: 'added',
      search: 'midnight',
      inspectedKey: 'fam-9',
      versions: { 'fam-9': 'sng-9b' },
    });
    writeDashboardView(addrA, {
      network: 'base',
      sort: 'plays',
      search: 'neon',
      selectedSongId: 'sng-42',
    });

    expect(readWorkspaceView(addrA)).toEqual({
      folder: 'album:alb-1',
      sort: 'added',
      search: 'midnight',
      inspectedKey: 'fam-9',
      versions: { 'fam-9': 'sng-9b' },
    });
    expect(readDashboardView(addrA)).toEqual({
      network: 'base',
      sort: 'plays',
      search: 'neon',
      selectedSongId: 'sng-42',
    });
    expect(readWorkspaceView(addrB)).toBeNull();
    expect(readDashboardView(addrB)).toBeNull();

    clearViewState();
    expect(readWorkspaceView(addrA)).toBeNull();
    expect(readDashboardView(addrA)).toBeNull();
  });
});

describe('store.deleteSong studio feed synchronization', () => {
  afterEach(() => {
    useStore.setState({ tracks: [] });
  });

  it('removes deleted songs from Studio tracks slice alongside playback state', () => {
    const songA = makeSong('sng-a');
    const songB = makeSong('sng-b');
    const tracks: Track[] = [
      { id: 'trk-a', batchId: 'b1', variation: 1, status: 'ready', progress: 100, song: songA },
      { id: 'trk-b', batchId: 'b1', variation: 2, status: 'ready', progress: 100, song: songB },
    ];
    useStore.setState({ tracks });

    store.deleteSong('sng-a');

    const remaining = useStore.getState().tracks;
    expect(remaining).toHaveLength(1);
    expect(remaining[0].song.id).toBe('sng-b');
  });
});
