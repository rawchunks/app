import { useMemo } from 'react';
import {
  Activity,
  Calendar,
  Clock,
  Disc3,
  DollarSign,
  Headphones,
  KeyRound,
  Layers,
  Music2,
  Radio,
} from 'lucide-react';
import type { DropdownOption } from '@/components/ui/dropdown';
import { getNetworkLogo } from '@/lib/chain/registry';
import type { NetworkFilter } from '@/lib/earnings';
import type { Album, EarningEventItem, Song, SongEarningsItem } from '@/lib/schema';

// ============================================================================
// Types (ZERO AG Grid / AG Charts imports!)
// ============================================================================

export type BlockId = 'chart' | 'songs' | 'feed';
export type DateWindow = '24h' | '7d' | '30d' | '180d';
export type RevenueSourceFilter = 'all' | 'streams' | 'licenses';
export type ChartView = 'profit' | 'plays' | 'streamed' | 'ratio';
export type SongsView = 'songs' | 'genre';
export type SongsSortKey = 'profit' | 'plays' | 'streamed' | 'ratio' | 'recent' | 'genre';
export type ListSortKey = 'profit' | 'sold' | 'plays' | 'recent';
export type GenreMetric = 'profit' | 'plays' | 'streamed';
export type FeedView = 'plays' | 'settlements';
export type PlaysFilter = 'all' | 'stream' | 'license';
export type SettlementsFilter = 'all' | 'settled';
export type StatId = 'profit' | 'plays' | 'streamed' | 'ratio' | 'licenses';

export interface EarnChartsProps {
  songs: Song[];
  songMetrics: Record<string, SongEarningsItem>;
  events?: EarningEventItem[];
  globalNetworkFilter: NetworkFilter;
  dateWindow?: DateWindow;
  onDateWindowChange?: (win: DateWindow) => void;
  sourceFilter?: RevenueSourceFilter;
  onSourceFilterChange?: (src: RevenueSourceFilter) => void;
  chartView?: ChartView;
  onChartViewChange?: (view: ChartView) => void;
  refreshToken?: number;
  onSelectSong?: (song: Song) => void;
}

export interface NormalizedSongRow {
  song: Song;
  songId: string;
  title: string;
  genre: string;
  allGenres: string[];
  genreLabel: string;
  network: string;
  networkFamily: 'base' | 'solana' | 'tempo' | 'other';
  networkLabel: string;
  logoUrl: string | null;
  profitUsd: number;
  streamProfitUsd: number;
  licenseProfitUsd: number;
  platformFeeUsd: number;
  grossUsd: number;
  plays: number;
  rawPlays: number;
  licensesSold: number;
  licensesMinted: number;
  licensesRemaining: number;
  durationMs: number;
  streamedMs: number;
  ratioPct: number;
  txHash: string | null;
  explorerUrl: string | null;
  lastPlayedAt: number;
}

export type EnrichedEventItem = EarningEventItem & {
  allGenres: string[];
  genreLabel: string;
};

export interface TimeSeriesBucket {
  index: number;
  startMs: number;
  endMs: number;
  label: string;
  royaltiesUsd: number;
  platformFeeUsd: number;
  totalUsd: number;
  plays: number;
  playTop0: number;
  playTop1: number;
  playTop2: number;
  playOthers: number;
  streamedMs: number;
  streamTop0: number;
  streamTop1: number;
  streamTop2: number;
  streamOthers: number;
  ratioWeightedSum: number;
  ratioWeightCount: number;
  ratioPct: number;
  avgRatioPct: number;
}

export interface OverviewStats {
  totalProfitUsd: number;
  totalPlays: number;
  totalStreamedMs: number;
  avgRatioPct: number;
}

export interface GenreSlice {
  genre: string;
  profitUsd: number;
  plays: number;
  streamedMs: number;
  licensesSold: number;
  ratioSum: number;
  songWeight: number;
  songCount: number;
  value: number;
  avgRatioPct: number;
  color: string;
  pct: number;
}

// ============================================================================
// Constants & Dropdown Option Arrays
// ============================================================================

export const DEFAULT_SERIES_PALETTE = [
  '#00ff41',
  '#00ccff',
  '#ff2a6d',
  '#ffaa00',
  '#00e676',
  '#38bdf8',
] as const;

export const DATE_WINDOW_OPTIONS: DropdownOption<DateWindow>[] = [
  { value: '24h', label: 'LAST 24H', icon: Calendar, tooltip: 'Activity over the last 24 hours' },
  { value: '7d', label: 'LAST 7D', icon: Calendar, tooltip: 'Activity over the last 7 days' },
  { value: '30d', label: 'LAST 30D', icon: Calendar, tooltip: 'Activity over the last 30 days' },
  { value: '180d', label: 'LAST 6M', icon: Calendar, tooltip: 'Activity over the last 6 months' },
];

export const SOURCE_OPTIONS: DropdownOption<RevenueSourceFilter>[] = [
  { value: 'all', label: 'ALL SOURCES', icon: Layers, tooltip: 'Combined earnings from streams and licenses' },
  { value: 'streams', label: 'STREAMS', icon: Headphones, tooltip: 'Royalties from pay-per-stream plays' },
  { value: 'licenses', label: 'LICENSES', icon: KeyRound, tooltip: 'Royalties from commercial & remix license sales' },
];

export const LIST_SORT_OPTIONS: DropdownOption<ListSortKey>[] = [
  { value: 'profit', label: 'PROFIT', icon: DollarSign, tooltip: 'Sort releases by net profit' },
  { value: 'sold', label: 'LICENSES SOLD', icon: Disc3, tooltip: 'Sort releases by licenses sold' },
  { value: 'plays', label: 'PLAYS', icon: Headphones, tooltip: 'Sort releases by public plays' },
  { value: 'recent', label: 'RECENT', icon: Clock, tooltip: 'Sort releases by most recent' },
];

export const CHART_VIEW_OPTIONS: DropdownOption<ChartView>[] = [
  { value: 'profit', label: 'PROFIT', icon: DollarSign, tooltip: 'Net creator royalties (80%) and platform fee breakdown over time' },
  { value: 'plays', label: 'PLAYS', icon: Headphones, tooltip: 'Recorded plays segmented by Top 3 songs + Others' },
  { value: 'streamed', label: 'STREAMED', icon: Clock, tooltip: 'Recorded listening duration segmented by Top 3 songs + Others' },
  { value: 'ratio', label: 'RATIO', icon: Activity, tooltip: 'Percentage of track duration streamed vs. average' },
];

export const SONGS_VIEW_OPTIONS: DropdownOption<SongsView>[] = [
  { value: 'songs', label: 'SONGS', icon: Music2, tooltip: 'Per-song performance, earnings, and listening ratio' },
  { value: 'genre', label: 'BY GENRE', icon: Layers, tooltip: 'Catalog performance aggregated by genre' },
];

export const SONGS_SORT_OPTIONS: DropdownOption<SongsSortKey>[] = [
  { value: 'profit', label: 'PROFIT', icon: DollarSign, tooltip: 'Sort songs by net profit earned' },
  { value: 'plays', label: 'PLAYS', icon: Headphones, tooltip: 'Sort songs by play count' },
  { value: 'streamed', label: 'STREAMED', icon: Clock, tooltip: 'Sort songs by total listening duration' },
  { value: 'ratio', label: 'RATIO', icon: Activity, tooltip: 'Sort songs by streamed-to-duration ratio (%)' },
  { value: 'recent', label: 'RECENT', icon: Clock, tooltip: 'Sort songs by most recent activity' },
  { value: 'genre', label: 'GENRE', icon: Layers, tooltip: 'Sort songs alphabetically by genre' },
];

export const GENRE_METRIC_OPTIONS: DropdownOption<GenreMetric>[] = [
  { value: 'profit', label: 'PROFIT', icon: DollarSign, tooltip: 'Share of net profit by genre' },
  { value: 'plays', label: 'PLAYS', icon: Headphones, tooltip: 'Share of total plays by genre' },
  { value: 'streamed', label: 'STREAMED', icon: Clock, tooltip: 'Share of total listening duration by genre' },
];

export const FEED_VIEW_OPTIONS: DropdownOption<FeedView>[] = [
  { value: 'plays', label: 'PLAYS', icon: Radio, tooltip: 'Chronological stream and license activity feed' },
  { value: 'settlements', label: 'SETTLEMENTS', icon: Layers, tooltip: 'Verified royalty settlements and receipts' },
];

// ============================================================================
// Pure Time Horizon & Anchor Helpers
// ============================================================================

export function windowDurationMs(dateWindow: DateWindow): number {
  const hours =
    dateWindow === '24h'
      ? 24
      : dateWindow === '7d'
        ? 24 * 7
        : dateWindow === '30d'
          ? 24 * 30
          : 24 * 180;
  return hours * 3600_000;
}

export function computeAnchorNow(
  events: readonly Pick<EarningEventItem, 'timestamp'>[] = [],
  now: number = Date.now(),
): number {
  let latest = Number.isFinite(now) && now > 0 ? now : Date.now();
  for (const ev of events) {
    if (Number.isFinite(ev.timestamp) && ev.timestamp > latest) {
      latest = ev.timestamp;
    }
  }
  return latest;
}

export function computeWindowBounds(
  dateWindow: DateWindow,
  events: readonly Pick<EarningEventItem, 'timestamp'>[] = [],
  now: number = Date.now(),
): { anchorNow: number; cutoffMs: number } {
  const anchorNow = computeAnchorNow(events, now);
  return {
    anchorNow,
    cutoffMs: anchorNow - windowDurationMs(dateWindow),
  };
}

/**
 * Reactive anchor timestamp that advances whenever earnings data, date window,
 * or manual refresh triggers update — preventing stale mount-time horizons.
 */
export function useAnchorNow(
  dateWindow: DateWindow,
  events: readonly Pick<EarningEventItem, 'timestamp'>[],
  songs: readonly Song[],
  songMetrics: Record<string, SongEarningsItem>,
  refreshToken = 0,
): number {
  return useMemo(() => {
    void dateWindow;
    void songs;
    void songMetrics;
    void refreshToken;
    return computeAnchorNow(events, Date.now());
  }, [dateWindow, events, songs, songMetrics, refreshToken]);
}

// ============================================================================
// Pure Data Normalization, Version Grouping & Proportional Genre Attribution
// ============================================================================

export function dedupeGenres(raw: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    for (const part of entry.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(trimmed);
      }
    }
  }
  return out;
}

export function computePublishedVersions(songs: readonly Song[]): Map<string, number> {
  const groups = new Map<string, Song[]>();
  const titleToGroupKey = new Map<string, string>();
  for (const s of songs) {
    const famKey = s.family ? `fam:${s.family}` : null;
    const normTitle = (s.title || '').trim().toLowerCase();
    const titleKey = normTitle ? `title:${normTitle}` : null;
    let groupKey = famKey || titleKey || `id:${s.id}`;
    if (famKey && groups.has(famKey)) groupKey = famKey;
    else if (titleKey && titleToGroupKey.has(titleKey)) groupKey = titleToGroupKey.get(titleKey)!;
    if (titleKey) titleToGroupKey.set(titleKey, groupKey);
    if (famKey) titleToGroupKey.set(famKey, groupKey);
    const list = groups.get(groupKey);
    if (list) list.push(s);
    else groups.set(groupKey, [s]);
  }
  const versionMap = new Map<string, number>();
  for (const list of groups.values()) {
    if (list.length <= 1) continue;
    const sorted = [...list].sort((a, b) => {
      const vDiff = (a.version ?? 1) - (b.version ?? 1);
      if (vDiff !== 0) return vDiff;
      const tA = Date.parse(a.created_at || '') || 0;
      const tB = Date.parse(b.created_at || '') || 0;
      if (tA !== tB) return tA - tB;
      return a.id.localeCompare(b.id);
    });
    sorted.forEach((song, idx) => versionMap.set(song.id, idx + 1));
  }
  return versionMap;
}

export function filterAndSortReleases(
  publishedSongs: readonly Song[],
  allowedSongs: readonly Song[],
  allSongMetrics: Record<string, SongEarningsItem>,
  search: string,
  sortBy: ListSortKey,
  resolveAlbumNames: (song: Song) => string,
): Song[] {
  const allowedIds = new Set(allowedSongs.map((s) => s.id));
  const q = search.trim().toLowerCase();
  const matched = publishedSongs.filter((song) => {
    if (!allowedIds.has(song.id)) return false;
    if (!q) return true;
    return (
      song.title.toLowerCase().includes(q) ||
      (song.tags || []).some((t) => t.toLowerCase().includes(q)) ||
      resolveAlbumNames(song).toLowerCase().includes(q)
    );
  });

  return [...matched].sort((a, b) => {
    const mA = allSongMetrics[a.id];
    const mB = allSongMetrics[b.id];
    if (sortBy === 'profit') {
      const diff = (mB?.totalProfitUsd ?? 0) - (mA?.totalProfitUsd ?? 0);
      if (diff !== 0) return diff;
    } else if (sortBy === 'sold') {
      const diff = (mB?.licensesSold ?? 0) - (mA?.licensesSold ?? 0);
      if (diff !== 0) return diff;
    } else if (sortBy === 'plays') {
      const diff = (mB?.plays ?? b.plays ?? 0) - (mA?.plays ?? a.plays ?? 0);
      if (diff !== 0) return diff;
    }
    return (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0);
  });
}

export function resolveSongAlbumTitleString(
  albumIds: readonly string[],
  albumsMap: ReadonlyMap<string, Album>,
): string {
  return albumIds.map((id) => albumsMap.get(id)?.title || '').join(' ');
}

export function normalizeSongs(
  songs: readonly Song[],
  songMetrics: Record<string, SongEarningsItem>,
  globalNetworkFilter: NetworkFilter,
  sourceFilter: RevenueSourceFilter,
): NormalizedSongRow[] {
  const rows: NormalizedSongRow[] = [];
  for (const song of songs) {
    const m = songMetrics[song.id];
    if (!m) continue;
    if (globalNetworkFilter !== 'all' && m.networkFamily !== globalNetworkFilter) continue;

    const profitUsd =
      sourceFilter === 'streams'
        ? m.streamProfitUsd
        : sourceFilter === 'licenses'
          ? m.licenseProfitUsd
          : m.totalProfitUsd;

    const grossRatio = m.totalProfitUsd > 0 && m.grossUsd > 0 ? m.grossUsd / m.totalProfitUsd : 1.25;
    const grossUsd =
      sourceFilter === 'all' && (m.grossUsd > 0 || profitUsd === 0)
        ? Number(m.grossUsd.toFixed(6))
        : Number((profitUsd * grossRatio).toFixed(6));
    const platformFeeUsd =
      sourceFilter === 'all' && (m.grossUsd > 0 || profitUsd === 0)
        ? Number(m.platformFeeUsd.toFixed(6))
        : Number(Math.max(0, grossUsd - profitUsd).toFixed(6));

    const plays = sourceFilter === 'licenses' ? m.licensesSold : m.plays;
    const durationMs =
      m.durationMs && m.durationMs > 0
        ? m.durationMs
        : Math.round(Math.max(0, Number(song.duration || 0)) * 1000);
    const streamedMs =
      sourceFilter === 'licenses' ? 0 : Math.max(0, Math.round(Number(m.streamedMs || 0)));
    const ratioPct = sourceFilter === 'licenses' ? 0 : m.ratioPct > 0 ? m.ratioPct : 0;

    const dedupedGenres = dedupeGenres([
      ...(Array.isArray(m.genres) ? m.genres : []),
      ...(Array.isArray(song.genres) ? song.genres : []),
      m.primaryGenre || '',
    ]);
    const allGenres = dedupedGenres.length > 0 ? dedupedGenres : ['Audio'];
    const lastPlayedAt = m.lastPlayedAt && m.lastPlayedAt > 0 ? m.lastPlayedAt : 0;

    rows.push({
      song,
      songId: song.id,
      title: song.title || 'Untitled',
      genre: allGenres[0],
      allGenres,
      genreLabel: allGenres.join(', '),
      network: m.network || 'other',
      networkFamily: m.networkFamily,
      networkLabel: m.networkLabel,
      logoUrl: getNetworkLogo(m.network || m.networkFamily),
      profitUsd,
      streamProfitUsd: m.streamProfitUsd,
      licenseProfitUsd: m.licenseProfitUsd,
      platformFeeUsd,
      grossUsd,
      plays,
      rawPlays: m.plays,
      licensesSold: m.licensesSold,
      licensesMinted: m.licensesMinted,
      licensesRemaining: m.licensesRemaining,
      durationMs,
      streamedMs,
      ratioPct,
      txHash: m.txHash || song.tx_hash || null,
      explorerUrl: m.explorerUrl || song.tx_url || null,
      lastPlayedAt,
    });
  }
  return rows;
}

export function enrichEvents(
  events: readonly EarningEventItem[],
  normalizedSongs: readonly NormalizedSongRow[],
  globalNetworkFilter: NetworkFilter,
  sourceFilter: RevenueSourceFilter,
  windowCutoffMs: number,
): EnrichedEventItem[] {
  const songById = new Map(normalizedSongs.map((s) => [s.songId, s]));
  const result: EnrichedEventItem[] = [];

  for (const ev of events) {
    if (globalNetworkFilter !== 'all' && ev.networkFamily !== globalNetworkFilter) continue;
    if (sourceFilter === 'streams' && ev.kind !== 'stream') continue;
    if (sourceFilter === 'licenses' && ev.kind !== 'license') continue;
    const ts = ev.timestamp;
    if (!Number.isFinite(ts) || ts <= 0 || ts < windowCutoffMs) continue;

    const songRow = songById.get(ev.songId);
    const durationMs = ev.durationMs || songRow?.durationMs || 0;
    const fallbackGenres = dedupeGenres([ev.genre || 'Audio']);
    const allGenres =
      songRow?.allGenres && songRow.allGenres.length > 0
        ? songRow.allGenres
        : fallbackGenres.length > 0
          ? fallbackGenres
          : ['Audio'];

    result.push({
      ...ev,
      allGenres,
      genreLabel: allGenres.join(', '),
      durationMs,
    });
  }

  return result.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
}

export function buildTimeSeries(
  dateWindow: DateWindow,
  anchorNow: number,
  windowCutoffMs: number,
  unifiedEvents: readonly EnrichedEventItem[],
  topPlaysSongs: readonly NormalizedSongRow[],
  topStreamedSongs: readonly NormalizedSongRow[],
): TimeSeriesBucket[] {
  const bucketCount =
    dateWindow === '24h' ? 12 : dateWindow === '7d' ? 7 : dateWindow === '30d' ? 15 : 12;
  const totalWindowMs = Math.max(1, anchorNow - windowCutoffMs);
  const stepMs = Math.max(1, Math.floor(totalWindowMs / bucketCount));

  const playTopIds = topPlaysSongs.map((s) => s.songId);
  const streamTopIds = topStreamedSongs.map((s) => s.songId);

  const buckets = Array.from({ length: bucketCount }, (_, idx) => {
    const startMs = windowCutoffMs + idx * stepMs;
    const endMs = idx === bucketCount - 1 ? anchorNow + 1000 : startMs + stepMs;
    const d = new Date(startMs);
    const label =
      dateWindow === '24h'
        ? d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })
        : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

    return {
      index: idx,
      startMs,
      endMs,
      label,
      royaltiesUsd: 0,
      platformFeeUsd: 0,
      totalUsd: 0,
      plays: 0,
      playTop0: 0,
      playTop1: 0,
      playTop2: 0,
      playOthers: 0,
      streamedMs: 0,
      streamTop0: 0,
      streamTop1: 0,
      streamTop2: 0,
      streamOthers: 0,
      ratioWeightedSum: 0,
      ratioWeightCount: 0,
      ratioPct: 0,
    };
  });

  for (const ev of unifiedEvents) {
    const ts = ev.timestamp;
    if (!Number.isFinite(ts) || ts <= 0) continue;
    const clampedTs = Math.max(windowCutoffMs, Math.min(anchorNow, ts));
    const bIdx = Math.min(
      bucketCount - 1,
      Math.max(0, Math.floor((clampedTs - windowCutoffMs) / stepMs)),
    );
    const b = buckets[bIdx];
    b.royaltiesUsd = Number((b.royaltiesUsd + ev.royaltiesUsd).toFixed(6));
    b.platformFeeUsd = Number((b.platformFeeUsd + ev.platformFeeUsd).toFixed(6));
    b.totalUsd = Number((b.royaltiesUsd + b.platformFeeUsd).toFixed(6));

    if (ev.kind === 'stream') {
      b.plays += 1;
      const pIdx = playTopIds.indexOf(ev.songId);
      if (pIdx === 0) b.playTop0 += 1;
      else if (pIdx === 1) b.playTop1 += 1;
      else if (pIdx === 2) b.playTop2 += 1;
      else b.playOthers += 1;
    }

    const msIncrement = Math.max(0, Math.round(ev.streamedMs || 0));
    if (msIncrement > 0) {
      b.streamedMs += msIncrement;
      const sIdx = streamTopIds.indexOf(ev.songId);
      if (sIdx === 0) b.streamTop0 += msIncrement;
      else if (sIdx === 1) b.streamTop1 += msIncrement;
      else if (sIdx === 2) b.streamTop2 += msIncrement;
      else b.streamOthers += msIncrement;
    }

    if (ev.ratioPct > 0) {
      b.ratioWeightedSum += ev.ratioPct;
      b.ratioWeightCount += 1;
    }
  }

  const activeRatioBuckets = buckets.filter((b) => b.ratioWeightCount > 0);
  const overallAvgRatio =
    activeRatioBuckets.length > 0
      ? Number(
          (
            activeRatioBuckets.reduce(
              (acc, b) => acc + b.ratioWeightedSum / b.ratioWeightCount,
              0,
            ) / activeRatioBuckets.length
          ).toFixed(1),
        )
      : 0;

  return buckets.map((b) => ({
    ...b,
    ratioPct:
      b.ratioWeightCount > 0 ? Number((b.ratioWeightedSum / b.ratioWeightCount).toFixed(1)) : 0,
    avgRatioPct: overallAvgRatio,
  }));
}

export function computeOverviewStats(normalizedSongs: readonly NormalizedSongRow[]): OverviewStats {
  const totalProfitUsd = normalizedSongs.reduce((acc, s) => acc + s.profitUsd, 0);
  const totalPlays = normalizedSongs.reduce((acc, s) => acc + s.rawPlays, 0);
  const totalStreamedMs = normalizedSongs.reduce((acc, s) => acc + s.streamedMs, 0);
  const songsWithRatio = normalizedSongs.filter((s) => s.ratioPct > 0);
  const avgRatioPct =
    songsWithRatio.length > 0
      ? Number(
          (
            songsWithRatio.reduce((acc, s) => acc + s.ratioPct, 0) / songsWithRatio.length
          ).toFixed(1),
        )
      : 0;

  return {
    totalProfitUsd,
    totalPlays,
    totalStreamedMs,
    avgRatioPct,
  };
}

/**
 * Proportionally attributes each song's earnings, plays, listening time,
 * licenses sold, and song weight across its genres (`1 / genres.length` per tag)
 * so totals across genres sum to 100% of catalog totals with zero double-counting.
 */
export function aggregateGenreBreakdown(
  songs: readonly NormalizedSongRow[],
  genreMetric: GenreMetric,
  palette: readonly string[] = DEFAULT_SERIES_PALETTE,
): GenreSlice[] {
  const buckets = new Map<
    string,
    {
      genre: string;
      profitUsd: number;
      plays: number;
      streamedMs: number;
      licensesSold: number;
      ratioSum: number;
      songWeight: number;
      songCount: number;
    }
  >();

  for (const row of songs) {
    const deduped = dedupeGenres(
      row.allGenres && row.allGenres.length > 0 ? row.allGenres : [row.genre || 'Audio'],
    );
    const genresForRow = deduped.length > 0 ? deduped : ['Audio'];
    const share = 1 / genresForRow.length;

    for (const genre of genresForRow) {
      const cur = buckets.get(genre) || {
        genre,
        profitUsd: 0,
        plays: 0,
        streamedMs: 0,
        licensesSold: 0,
        ratioSum: 0,
        songWeight: 0,
        songCount: 0,
      };
      cur.profitUsd += row.profitUsd * share;
      cur.plays += row.rawPlays * share;
      cur.streamedMs += row.streamedMs * share;
      cur.licensesSold += row.licensesSold * share;
      cur.ratioSum += row.ratioPct * share;
      cur.songWeight += share;
      cur.songCount += 1;
      buckets.set(genre, cur);
    }
  }

  const items = Array.from(buckets.values()).map((g) => {
    const rawValue =
      genreMetric === 'profit'
        ? g.profitUsd
        : genreMetric === 'plays'
          ? g.plays
          : g.streamedMs;
    return { ...g, rawValue };
  });

  items.sort(
    (a, b) => b.rawValue - a.rawValue || b.plays - a.plays || a.genre.localeCompare(b.genre),
  );
  const total = items.reduce((acc, item) => acc + item.rawValue, 0);
  const activePalette = palette.length > 0 ? palette : DEFAULT_SERIES_PALETTE;

  return items.map((item, idx) => ({
    genre: item.genre,
    profitUsd: Number(item.profitUsd.toFixed(6)),
    plays: Number(item.plays.toFixed(6)),
    streamedMs: Number(item.streamedMs.toFixed(3)),
    licensesSold: Number(item.licensesSold.toFixed(6)),
    ratioSum: Number(item.ratioSum.toFixed(6)),
    songWeight: Number(item.songWeight.toFixed(6)),
    songCount: item.songCount,
    value: Number(item.rawValue.toFixed(6)),
    avgRatioPct:
      item.songWeight > 0 ? Number((item.ratioSum / item.songWeight).toFixed(1)) : 0,
    color: activePalette[idx % activePalette.length],
    pct: total > 0 ? (item.rawValue / total) * 100 : 100 / Math.max(1, items.length),
  }));
}

// ============================================================================
// Pure Formatting & Row Identity Helpers
// ============================================================================

export function escapeHtml(raw: string): string {
  return String(raw ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function ratioTone(pct: number): 'emerald' | 'amber' | 'danger' {
  if (pct >= 65) return 'emerald';
  if (pct >= 35) return 'amber';
  return 'danger';
}

export function formatSharePlays(plays: number): string {
  if (!Number.isFinite(plays) || plays <= 0) return '0';
  return Number.isInteger(plays)
    ? plays.toLocaleString('en-US')
    : plays.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

export const getSongRowId = <T extends { songId: string }>(params: { data: T }) =>
  params.data.songId;

export const getGenreRowId = <T extends { genre: string }>(params: { data: T }) =>
  params.data.genre;
