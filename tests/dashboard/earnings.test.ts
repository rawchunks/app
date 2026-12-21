import fs from 'node:fs';
import path from 'node:path';
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  aggregateGenreBreakdown,
  buildTimeSeries,
  computeAnchorNow,
  computeWindowBounds,
  enrichEvents,
  useAnchorNow,
  windowDurationMs,
  type DateWindow,
  type NormalizedSongRow,
} from '../../src/components/dashboard/types';
import type { EarningEventItem, Song, SongEarningsItem } from '../../src/lib/schema';

function makeSong(id: string, title: string, genres: string[]): Song {
  return {
    id,
    title,
    url: `https://cdn.example.com/${id}.mp3`,
    creator: '0xabc',
    licenses: 10,
    license_price: 5,
    stream_price: 0.01,
    public: true,
    genres,
    tags: genres,
    created_at: '2026-06-01T00:00:00Z',
  };
}

function makeRow(
  id: string,
  allGenres: string[],
  metrics: {
    profitUsd: number;
    rawPlays: number;
    streamedMs: number;
    licensesSold?: number;
    ratioPct?: number;
  },
): NormalizedSongRow {
  const song = makeSong(id, `Track ${id}`, allGenres);
  return {
    song,
    songId: id,
    title: song.title,
    genre: allGenres[0] || 'Audio',
    allGenres,
    genreLabel: allGenres.join(', '),
    network: 'eip155:8453',
    networkFamily: 'base',
    networkLabel: 'Base',
    logoUrl: null,
    profitUsd: metrics.profitUsd,
    streamProfitUsd: metrics.profitUsd,
    licenseProfitUsd: 0,
    platformFeeUsd: Number((metrics.profitUsd * 0.25).toFixed(6)),
    grossUsd: Number((metrics.profitUsd * 1.25).toFixed(6)),
    plays: metrics.rawPlays,
    rawPlays: metrics.rawPlays,
    licensesSold: metrics.licensesSold ?? 0,
    licensesMinted: 10,
    licensesRemaining: 10 - (metrics.licensesSold ?? 0),
    durationMs: 180_000,
    streamedMs: metrics.streamedMs,
    ratioPct: metrics.ratioPct ?? 0,
    txHash: null,
    explorerUrl: null,
    lastPlayedAt: 0,
  };
}

function makeEvent(id: string, songId: string, timestamp: number, royaltiesUsd = 1): EarningEventItem {
  return {
    id,
    songId,
    songTitle: `Track ${songId}`,
    genre: 'Electronic',
    network: 'eip155:8453',
    networkFamily: 'base',
    networkLabel: 'Base',
    kind: 'stream',
    royaltiesUsd,
    platformFeeUsd: royaltiesUsd * 0.25,
    totalUsd: royaltiesUsd * 1.25,
    streamedMs: 60_000,
    durationMs: 180_000,
    ratioPct: 33.3,
    txHash: null,
    explorerUrl: null,
    payer: null,
    timestamp,
  };
}

describe('Dashboard proportional multi-genre attribution', () => {
  it('splits a multi-genre song equally (1 / genres.length) across all tags without double-counting', () => {
    const songs = [
      makeRow('s1', ['Electronic', 'Synthwave'], {
        profitUsd: 10,
        rawPlays: 20,
        streamedMs: 120_000,
        licensesSold: 4,
        ratioPct: 80,
      }),
    ];

    const slices = aggregateGenreBreakdown(songs, 'profit');
    expect(slices).toHaveLength(2);

    for (const slice of slices) {
      expect(slice.profitUsd).toBe(5);
      expect(slice.plays).toBe(10);
      expect(slice.streamedMs).toBe(60_000);
      expect(slice.licensesSold).toBe(2);
      expect(slice.songWeight).toBe(0.5);
      expect(slice.songCount).toBe(1);
      expect(slice.avgRatioPct).toBe(80);
      expect(slice.pct).toBeCloseTo(50, 6);
    }

    const totalProfit = slices.reduce((sum, s) => sum + s.profitUsd, 0);
    const totalPlays = slices.reduce((sum, s) => sum + s.plays, 0);
    const totalStreamed = slices.reduce((sum, s) => sum + s.streamedMs, 0);
    const totalLicenses = slices.reduce((sum, s) => sum + s.licensesSold, 0);
    const totalWeight = slices.reduce((sum, s) => sum + s.songWeight, 0);
    const totalPct = slices.reduce((sum, s) => sum + s.pct, 0);

    expect(totalProfit).toBeCloseTo(10, 6);
    expect(totalPlays).toBeCloseTo(20, 6);
    expect(totalStreamed).toBeCloseTo(120_000, 3);
    expect(totalLicenses).toBeCloseTo(4, 6);
    expect(totalWeight).toBeCloseTo(1, 6);
    expect(totalPct).toBeCloseTo(100, 6);
  });

  it('preserves exact 100% catalog totals across mixed single- and multi-genre songs for every metric', () => {
    const songs = [
      makeRow('s1', ['Rock', 'Electronic', 'electronic'], {
        profitUsd: 12,
        rawPlays: 30,
        streamedMs: 90_000,
        licensesSold: 2,
        ratioPct: 80,
      }),
      makeRow('s2', ['Rock'], {
        profitUsd: 8,
        rawPlays: 10,
        streamedMs: 60_000,
        licensesSold: 1,
        ratioPct: 50,
      }),
      makeRow('s3', ['Jazz', 'Lo-Fi', 'Ambient'], {
        profitUsd: 9,
        rawPlays: 15,
        streamedMs: 45_000,
        licensesSold: 3,
        ratioPct: 90,
      }),
      makeRow('s4', [], {
        profitUsd: 1,
        rawPlays: 5,
        streamedMs: 5_000,
        licensesSold: 0,
        ratioPct: 40,
      }),
    ];

    const expectedProfit = 12 + 8 + 9 + 1;
    const expectedPlays = 30 + 10 + 15 + 5;
    const expectedStreamed = 90_000 + 60_000 + 45_000 + 5_000;
    const expectedLicenses = 2 + 1 + 3 + 0;

    for (const metric of ['profit', 'plays', 'streamed'] as const) {
      const slices = aggregateGenreBreakdown(songs, metric);

      expect(slices.reduce((sum, s) => sum + s.profitUsd, 0)).toBeCloseTo(expectedProfit, 4);
      expect(slices.reduce((sum, s) => sum + s.plays, 0)).toBeCloseTo(expectedPlays, 4);
      expect(slices.reduce((sum, s) => sum + s.streamedMs, 0)).toBeCloseTo(expectedStreamed, 1);
      expect(slices.reduce((sum, s) => sum + s.licensesSold, 0)).toBeCloseTo(expectedLicenses, 4);
      expect(slices.reduce((sum, s) => sum + s.songWeight, 0)).toBeCloseTo(songs.length, 4);
      expect(slices.reduce((sum, s) => sum + s.pct, 0)).toBeCloseTo(100, 6);

      const rock = slices.find((s) => s.genre === 'Rock');
      expect(rock).toBeDefined();
      expect(rock!.profitUsd).toBeCloseTo(6 + 8, 6);
      expect(rock!.plays).toBeCloseTo(15 + 10, 6);
      expect(rock!.streamedMs).toBeCloseTo(45_000 + 60_000, 3);
      expect(rock!.songWeight).toBeCloseTo(1.5, 6);
      expect(rock!.avgRatioPct).toBeCloseTo(60, 1);

      const electronic = slices.find((s) => s.genre === 'Electronic');
      expect(electronic).toBeDefined();
      expect(electronic!.profitUsd).toBeCloseTo(6, 6);
      expect(electronic!.songWeight).toBeCloseTo(0.5, 6);

      const audioFallback = slices.find((s) => s.genre === 'Audio');
      expect(audioFallback).toBeDefined();
      expect(audioFallback!.profitUsd).toBeCloseTo(1, 6);
    }
  });

  it('returns an empty array for an empty song catalog', () => {
    expect(aggregateGenreBreakdown([], 'profit')).toEqual([]);
  });
});

describe('Dashboard anchorNow refresh behavior', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('advances anchorNow and window cutoffs when system time or events advance', () => {
    const t0 = Date.UTC(2026, 6, 1, 12, 0, 0);
    const tLater = t0 + 2 * 3600_000;

    const initial = computeWindowBounds('24h', [], t0);
    expect(initial.anchorNow).toBe(t0);
    expect(initial.cutoffMs).toBe(t0 - windowDurationMs('24h'));

    const futureEvent = makeEvent('ev-new', 's1', tLater + 30_000, 4);
    const updated = computeWindowBounds('24h', [futureEvent], tLater);
    expect(updated.anchorNow).toBe(tLater + 30_000);
    expect(updated.anchorNow).toBeGreaterThan(initial.anchorNow);

    const row = makeRow('s1', ['Electronic'], { profitUsd: 4, rawPlays: 1, streamedMs: 60_000 });
    const enriched = enrichEvents([futureEvent], [row], 'all', 'all', updated.cutoffMs);
    expect(enriched).toHaveLength(1);

    const series = buildTimeSeries('24h', updated.anchorNow, updated.cutoffMs, enriched, [row], [row]);
    expect(series.reduce((sum, b) => sum + b.royaltiesUsd, 0)).toBeCloseTo(4, 6);
    expect(series[series.length - 1].endMs).toBeGreaterThan(futureEvent.timestamp);
  });

  it('refreshes useAnchorNow when dateWindow, events, or refreshToken updates instead of staying frozen at mount', () => {
    vi.useFakeTimers();
    const mountTime = Date.UTC(2026, 6, 10, 8, 0, 0);
    vi.setSystemTime(mountTime);

    const initialSongs: Song[] = [makeSong('s1', 'Song One', ['Electronic'])];
    const initialMetrics: Record<string, SongEarningsItem> = {};
    const initialEvents: EarningEventItem[] = [makeEvent('e1', 's1', mountTime - 60_000)];

    type HookProps = {
      dateWindow: DateWindow;
      events: EarningEventItem[];
      songs: Song[];
      songMetrics: Record<string, SongEarningsItem>;
      refreshToken: number;
    };

    const { result, rerender } = renderHook(
      (props: HookProps) =>
        useAnchorNow(
          props.dateWindow,
          props.events,
          props.songs,
          props.songMetrics,
          props.refreshToken,
        ),
      {
        initialProps: {
          dateWindow: '24h',
          events: initialEvents,
          songs: initialSongs,
          songMetrics: initialMetrics,
          refreshToken: 0,
        },
      },
    );

    expect(result.current).toBe(mountTime);

    // Advance clock 10 minutes — unrelated rerender keeps anchor stable
    const tenMinLater = mountTime + 10 * 60_000;
    vi.setSystemTime(tenMinLater);
    rerender({
      dateWindow: '24h',
      events: initialEvents,
      songs: initialSongs,
      songMetrics: initialMetrics,
      refreshToken: 0,
    });
    expect(result.current).toBe(mountTime);

    // Switching dateWindow refreshes anchorNow to current time
    rerender({
      dateWindow: '7d',
      events: initialEvents,
      songs: initialSongs,
      songMetrics: initialMetrics,
      refreshToken: 0,
    });
    expect(result.current).toBe(tenMinLater);

    // Manual sync (refreshToken bump) refreshes anchorNow again
    const twentyMinLater = mountTime + 20 * 60_000;
    vi.setSystemTime(twentyMinLater);
    rerender({
      dateWindow: '7d',
      events: initialEvents,
      songs: initialSongs,
      songMetrics: initialMetrics,
      refreshToken: 1,
    });
    expect(result.current).toBe(twentyMinLater);

    // New earnings events arriving also refresh anchorNow
    const thirtyMinLater = mountTime + 30 * 60_000;
    vi.setSystemTime(thirtyMinLater);
    const nextEvents = [...initialEvents, makeEvent('e2', 's1', thirtyMinLater - 5_000)];
    rerender({
      dateWindow: '7d',
      events: nextEvents,
      songs: initialSongs,
      songMetrics: initialMetrics,
      refreshToken: 1,
    });
    expect(result.current).toBe(thirtyMinLater);
    expect(computeAnchorNow(nextEvents, thirtyMinLater)).toBe(thirtyMinLater);
  });
});

describe('Dashboard lazy bundle isolation', () => {
  const rootDir = path.resolve(import.meta.dirname, '../../src');

  it('keeps dashboard/types.ts completely free of AG Grid and AG Charts imports', () => {
    const source = fs.readFileSync(path.join(rootDir, 'components/dashboard/types.ts'), 'utf8');
    expect(source).not.toContain('ag-grid');
    expect(source).not.toContain('ag-charts');
  });

  it('lazy-loads dashboard/charts.tsx from pages/dashboard.tsx without static AG Grid/Charts imports', () => {
    const pageSource = fs.readFileSync(path.join(rootDir, 'pages/dashboard.tsx'), 'utf8');
    expect(pageSource).not.toContain('ag-grid');
    expect(pageSource).not.toContain('ag-charts');
    expect(pageSource).toContain("lazy(() => import('@/components/dashboard/charts'))");
  });

  it('does not export GenreBadges from dashboard/genres.tsx', () => {
    const genresSource = fs.readFileSync(path.join(rootDir, 'components/dashboard/genres.tsx'), 'utf8');
    expect(genresSource).not.toContain('GenreBadges');
    expect(genresSource).toContain('export function GenreBreakdown');
  });

  it('uses dashboard/theme.ts strictly for AG Charts without AG Grid imports', () => {
    expect(fs.existsSync(path.join(rootDir, 'components/dashboard/grid.ts'))).toBe(false);
    const themeSource = fs.readFileSync(path.join(rootDir, 'components/dashboard/theme.ts'), 'utf8');
    expect(themeSource).not.toContain('ag-grid');
    expect(themeSource).toContain('ag-charts-community');
  });
});
