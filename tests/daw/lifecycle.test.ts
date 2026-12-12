// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  clearDeletedSongMarker,
  isDeletedSong,
  purgeDeletedSongCache,
  useHydrate,
} from '../../src/components/daw/editor/lifecycle';
import { api } from '../../src/lib/api/client';
import { keys } from '../../src/lib/api/keys';
import { dawEngine } from '../../src/lib/daw/engine';
import { useDawStore } from '../../src/lib/daw/store';
import type { Song } from '../../src/lib/schema';
import { writeEditorSelection, writeWorkstationSong } from '../../src/lib/storage/account';
import { writeProject, writeWip } from '../../src/lib/storage/project';

function makeSong(id: string): Song {
  return {
    id,
    title: `Song ${id}`,
    creator: '0x4f5062acf4009fa24e94bd518a11b9e9becd2e0e',
    url: `https://example.test/${id}.wav`,
    duration: 90,
    tags: [],
    licenses: 20,
    stream_price: 0.01,
    license_price: 5,
    public: false,
    created_at: '2026-12-01T00:00:00Z',
  };
}

describe('editor lifecycle stale 404 cache cleanup', () => {
  const initialStore = { ...useDawStore.getInitialState() };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    clearDeletedSongMarker();
    Object.assign(useDawStore.getInitialState(), initialStore);
    vi.spyOn(dawEngine, 'resetProject').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'loadClip').mockResolvedValue(undefined);
    vi.spyOn(dawEngine, 'setTimeCallback').mockImplementation(() => {});
    vi.spyOn(dawEngine, 'seek').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
    clearDeletedSongMarker();
    vi.restoreAllMocks();
  });

  it('purgeDeletedSongCache removes project:*, wip:*, workstation:editing, and session entries only for the deleted song', () => {
    const deletedSong = makeSong('sng-deleted-404');
    const liveSong = makeSong('sng-live-200');

    writeProject({ song: deletedSong, stems: [], takes: [], commits: [] }, 'public');
    writeProject({ song: deletedSong, stems: [], takes: [], commits: [] }, deletedSong.creator);
    writeProject({ song: liveSong, stems: [], takes: [], commits: [] }, 'public');
    writeWip(deletedSong.id, { updatedAt: 1, tracks: [] });
    writeWip(liveSong.id, { updatedAt: 1, tracks: [] });
    localStorage.setItem('workstation:editing', JSON.stringify(deletedSong));
    writeWorkstationSong('editing', deletedSong);
    writeEditorSelection({ songId: deletedSong.id, family: deletedSong.id, start: 5, end: 15 });

    purgeDeletedSongCache(deletedSong.id);

    expect(isDeletedSong(deletedSong.id)).toBe(true);
    expect(localStorage.getItem(`project:public:${deletedSong.id}`)).toBeNull();
    expect(localStorage.getItem(`project:${deletedSong.creator}:${deletedSong.id}`)).toBeNull();
    expect(localStorage.getItem(`wip:${deletedSong.id}`)).toBeNull();
    expect(localStorage.getItem('workstation:editing')).toBeNull();
    expect(sessionStorage.getItem('editing')).toBeNull();
    expect(sessionStorage.getItem('editor_selection')).toBeNull();

    // Unrelated live songs remain untouched
    expect(localStorage.getItem(`project:public:${liveSong.id}`)).not.toBeNull();
    expect(localStorage.getItem(`wip:${liveSong.id}`)).not.toBeNull();
  });

  it('useHydrate automatically purges stale caches and halts hydration/WIP fetch when /api/editing/history returns 404', async () => {
    const song = makeSong('sng-gone-404');
    writeProject({ song, stems: [], takes: [], commits: [] }, 'public');
    writeWip(song.id, { updatedAt: 100, tracks: [] });
    localStorage.setItem('workstation:editing', JSON.stringify(song));
    writeWorkstationSong('editing', song);

    const fetchMock = vi.spyOn(api, 'fetch').mockImplementation(async (path: string) => {
      if (path.includes(`/api/editing/history/${song.id}`)) {
        return new Response(JSON.stringify({ error: 'Song not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(keys.check.song(song.id, song.creator), { check: null, previous: null });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);

    const scopeRef = { current: 1 };
    const sessionRef = { current: false };
    const wipHydratedRef = { current: false };
    const lastWipRef = { current: null as Record<string, unknown> | null };
    const pollTimersRef = { current: new Map<string, ReturnType<typeof setTimeout>>() };
    const pendingSelectionRef = { current: null };

    renderHook(
      () =>
        useHydrate({
          song,
          readAddress: song.creator,
          accountId: song.creator,
          scopeRef,
          sessionRef,
          wipHydratedRef,
          lastWipRef,
          pollTimersRef,
          pendingSelectionRef,
          onPollLyrics: vi.fn(),
          onHydrateParameters: vi.fn(),
          onResetPrompts: vi.fn(),
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(isDeletedSong(song.id)).toBe(true);
    });

    expect(localStorage.getItem(`project:public:${song.id}`)).toBeNull();
    expect(localStorage.getItem(`wip:${song.id}`)).toBeNull();
    expect(localStorage.getItem('workstation:editing')).toBeNull();
    expect(sessionStorage.getItem('editing')).toBeNull();
    expect(wipHydratedRef.current).toBe(false);
    expect(lastWipRef.current).toBeNull();
    expect(queryClient.getQueryData(keys.check.song(song.id, song.creator))).toBeUndefined();

    // Never fell through to /api/editing/wip after /history returned 404
    const calledUrls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(calledUrls.some((u) => u.includes(`/api/editing/history/${song.id}`))).toBe(true);
    expect(calledUrls.some((u) => u.includes(`/api/editing/wip/${song.id}`))).toBe(false);

    await act(async () => {
      queryClient.clear();
    });
  });
});
