import { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, BarChart3, Globe, List, Music2, Radio, RotateCcw } from 'lucide-react';
import { Tooltip } from '../daw/tooltip';
import { useChain } from '../../contexts/network';
import { activeNetworkFilters, getNetworkLogo, type NetworkFilter } from '../../hooks/use-earnings';
import { BlockDropdown } from './dropdown';
import { ActivityFeed } from './feed';
import { SongsBlock } from './songs';
import { TimelineChart } from './timeline';
import {
  DATE_WINDOW_OPTIONS,
  SOURCE_OPTIONS,
  type BlockId,
  type ChartView,
  type DateWindow,
  type DropdownOption,
  type EarnChartsProps,
  type EnrichedEventItem,
  type NormalizedSongRow,
  type OverviewStats,
  type RevenueSourceFilter,
  type TimeSeriesBucket,
} from './utils';

export * from './utils';
export * from './dropdown';
export * from './timeline';
export * from './songs';
export * from './genres';
export * from './feed';

export function Earn({
  songs,
  songMetrics,
  events = [],
  globalNetworkFilter,
  onNetworkFilterChange,
  dateWindow: controlledDateWindow,
  onDateWindowChange,
  sourceFilter: controlledSourceFilter,
  onSourceFilterChange,
  chartView: controlledChartView,
  onChartViewChange,
  hideControlRail = false,
  earnView = 'charts',
  onEarnViewChange,
  onRefresh,
  isRefreshing = false,
  onSelectSong,
}: EarnChartsProps) {
  const [focusedBlock, setFocusedBlock] = useState<BlockId | null>(null);
  const [mobilePane, setMobilePane] = useState<BlockId>('chart');

  const [isMobile, setIsMobile] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 768px)').matches : false,
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(max-width: 768px)');
    const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    setIsMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const [internalDateWindow, setInternalDateWindow] = useState<DateWindow>('7d');
  const [internalSourceFilter, setInternalSourceFilter] = useState<RevenueSourceFilter>('all');
  const [internalChartView, setInternalChartView] = useState<ChartView>('profit');

  const dateWindow = controlledDateWindow ?? internalDateWindow;
  const setDateWindow = onDateWindowChange ?? setInternalDateWindow;
  const sourceFilter = controlledSourceFilter ?? internalSourceFilter;
  const setSourceFilter = onSourceFilterChange ?? setInternalSourceFilter;
  const chartView = controlledChartView ?? internalChartView;
  const setChartView = onChartViewChange ?? setInternalChartView;

  const toggleFocus = (id: BlockId) => {
    setFocusedBlock((prev) => (prev === id ? null : id));
  };

  const { chains } = useChain();
  const networkOptions = useMemo<DropdownOption<NetworkFilter>[]>(
    () => [
      { value: 'all', label: 'All', icon: Globe, tooltip: 'All active networks' },
      ...activeNetworkFilters(chains).map((item) => ({
        value: item.family,
        label: item.label,
        logoUrl: item.logoUrl,
        tooltip: `${item.label} network`,
      })),
    ],
    [chains],
  );

  const viewSwitchOptions = useMemo<DropdownOption<'list' | 'charts'>[]>(
    () => [
      { value: 'list', label: 'List', icon: List, tooltip: 'Switch to song list view' },
      {
        value: 'charts',
        label: 'Charts',
        icon: BarChart3,
        tooltip: 'Switch to interactive charts dashboard',
      },
    ],
    [],
  );

  const anchorNowRef = useRef<number>(Date.now());

  const windowCutoffMs = useMemo(() => {
    const now = anchorNowRef.current;
    const hours =
      dateWindow === '24h'
        ? 24
        : dateWindow === '7d'
          ? 24 * 7
          : dateWindow === '30d'
            ? 24 * 30
            : 24 * 180;
    return now - hours * 3600_000;
  }, [dateWindow]);

  const normalizedSongs = useMemo<NormalizedSongRow[]>(() => {
    return songs
      .map((song) => {
        const m = songMetrics[song.id];
        if (!m) return null;
        if (globalNetworkFilter !== 'all' && m.networkFamily !== globalNetworkFilter) {
          return null;
        }
        const profitUsd =
          sourceFilter === 'streams'
            ? m.streamProfitUsd
            : sourceFilter === 'licenses'
              ? m.licenseProfitUsd
              : m.totalProfitUsd;
        const grossUsd = Number((profitUsd / 0.8).toFixed(6));
        const platformFeeUsd = Number((grossUsd - profitUsd).toFixed(6));
        const plays = sourceFilter === 'licenses' ? m.licensesSold : m.plays;
        const durationMs =
          m.durationMs && m.durationMs > 0
            ? m.durationMs
            : Math.round(Math.max(0, Number(song.duration || 0)) * 1000);
        const streamedMs =
          sourceFilter === 'licenses'
            ? 0
            : Math.max(0, Math.round(Number(m.streamedMs || 0)));
        const ratioPct =
          sourceFilter === 'licenses'
            ? 0
            : m.ratioPct > 0
              ? m.ratioPct
              : 0;
        const rawGenres = [
          ...(Array.isArray(m.genres) ? m.genres : []),
          ...(Array.isArray(song.genres) ? song.genres : []),
          m.primaryGenre || '',
        ]
          .flatMap((g) => (typeof g === 'string' ? g.split(',') : []))
          .map((g) => g.trim())
          .filter(Boolean);
        const seenLower = new Set<string>();
        const dedupedGenres: string[] = [];
        for (const g of rawGenres) {
          const k = g.toLowerCase();
          if (!seenLower.has(k)) {
            seenLower.add(k);
            dedupedGenres.push(g);
          }
        }
        const allGenres = dedupedGenres.length > 0 ? dedupedGenres : ['Audio'];
        const genre = allGenres[0];
        const genreLabel = allGenres.join(', ');
        const lastPlayedAt = m.lastPlayedAt && m.lastPlayedAt > 0 ? m.lastPlayedAt : 0;

        return {
          song,
          songId: song.id,
          title: song.title || 'Untitled',
          genre,
          allGenres,
          genreLabel,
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
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [songs, songMetrics, globalNetworkFilter, sourceFilter]);

  const unifiedEvents = useMemo<EnrichedEventItem[]>(() => {
    const songById = new Map(normalizedSongs.map((s) => [s.songId, s]));

    return events
      .map((ev) => {
        const songRow = songById.get(ev.songId);
        const durationMs = ev.durationMs || songRow?.durationMs || 0;
        const fallbackEvGenres = (ev.genre || 'Audio')
          .split(',')
          .map((g) => g.trim())
          .filter(Boolean);
        const allGenres =
          songRow?.allGenres && songRow.allGenres.length > 0
            ? songRow.allGenres
            : fallbackEvGenres.length > 0
              ? fallbackEvGenres
              : ['Audio'];
        const genreLabel = allGenres.join(', ');

        return {
          ...ev,
          allGenres,
          genreLabel,
          durationMs,
        };
      })
      .filter((ev) => {
        if (globalNetworkFilter !== 'all' && ev.networkFamily !== globalNetworkFilter) return false;
        if (sourceFilter === 'streams' && ev.kind !== 'stream') return false;
        if (sourceFilter === 'licenses' && ev.kind !== 'license') return false;
        const ts = ev.timestamp;
        if (!Number.isFinite(ts) || ts <= 0 || ts < windowCutoffMs) return false;
        return true;
      })
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  }, [events, normalizedSongs, globalNetworkFilter, sourceFilter, windowCutoffMs]);

  const topPlaysSongs = useMemo(() => {
    return [...normalizedSongs]
      .sort((a, b) => b.rawPlays - a.rawPlays || b.profitUsd - a.profitUsd)
      .slice(0, 3);
  }, [normalizedSongs]);

  const topStreamedSongs = useMemo(() => {
    return [...normalizedSongs]
      .sort((a, b) => b.streamedMs - a.streamedMs || b.rawPlays - a.rawPlays)
      .slice(0, 3);
  }, [normalizedSongs]);

  const timeSeriesData = useMemo<TimeSeriesBucket[]>(() => {
    const now = anchorNowRef.current;
    const bucketCount =
      dateWindow === '24h' ? 12 : dateWindow === '7d' ? 7 : dateWindow === '30d' ? 15 : 12;
    const totalWindowMs = now - windowCutoffMs;
    const stepMs = Math.max(1, Math.floor(totalWindowMs / bucketCount));

    const playTopIds = topPlaysSongs.map((s) => s.songId);
    const streamTopIds = topStreamedSongs.map((s) => s.songId);

    const buckets = Array.from({ length: bucketCount }, (_, idx) => {
      const startMs = windowCutoffMs + idx * stepMs;
      const endMs = idx === bucketCount - 1 ? now + 1000 : startMs + stepMs;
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
      const clampedTs = Math.max(windowCutoffMs, Math.min(now, ts));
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

    return buckets.map((b) => {
      const ratioPct =
        b.ratioWeightCount > 0
          ? Number((b.ratioWeightedSum / b.ratioWeightCount).toFixed(1))
          : 0;
      return {
        ...b,
        ratioPct,
        avgRatioPct: overallAvgRatio,
      };
    });
  }, [
    dateWindow,
    windowCutoffMs,
    topPlaysSongs,
    topStreamedSongs,
    unifiedEvents,
  ]);

  const overviewStats = useMemo<OverviewStats>(() => {
    const totalProfitUsd = normalizedSongs.reduce((acc, s) => acc + s.profitUsd, 0);
    const totalPlays = normalizedSongs.reduce((acc, s) => acc + s.rawPlays, 0);
    const totalStreamedMs = normalizedSongs.reduce((acc, s) => acc + s.streamedMs, 0);
    const avgMsPerPlay = totalPlays > 0 && totalStreamedMs > 0 ? Math.round(totalStreamedMs / totalPlays) : 0;
    const songsWithRatio = normalizedSongs.filter((s) => s.ratioPct > 0);
    const avgRatioPct =
      songsWithRatio.length > 0
        ? Number(
          (
            songsWithRatio.reduce((acc, s) => acc + s.ratioPct, 0) / songsWithRatio.length
          ).toFixed(1),
        )
        : 0;
    const peakRatioPct =
      songsWithRatio.length > 0
        ? Number(Math.max(...songsWithRatio.map((s) => s.ratioPct)).toFixed(1))
        : 0;
    const licensesSold = normalizedSongs.reduce((acc, s) => acc + s.licensesSold, 0);
    const licensesMinted = normalizedSongs.reduce((acc, s) => acc + s.licensesMinted, 0);
    const licenseProfitUsd = normalizedSongs.reduce((acc, s) => acc + s.licenseProfitUsd, 0);

    return {
      totalProfitUsd,
      totalPlays,
      totalStreamedMs,
      avgMsPerPlay,
      avgRatioPct,
      peakRatioPct,
      licensesSold,
      licensesMinted,
      licenseProfitUsd,
      profitSparkline: timeSeriesData.map((d) => d.royaltiesUsd),
    };
  }, [normalizedSongs, timeSeriesData]);

  return (
    <div
      className="cm-dashboard"
      data-focus={isMobile ? undefined : (focusedBlock ?? undefined)}
      data-mobile-pane={isMobile ? mobilePane : undefined}
      data-rail={hideControlRail ? 'hidden' : undefined}
    >
      {!hideControlRail && (
        <header className="cm-dashboard-control-rail">
          <div className="cm-dashboard-control-rail__brand">
            {onEarnViewChange && (
              <BlockDropdown
                variant="header"
                value={earnView}
                options={viewSwitchOptions}
                onChange={onEarnViewChange}
                ariaLabel="Switch Dashboard View"
              />
            )}
            {isRefreshing && <span className="cm-dashboard__updating">UPDATING…</span>}
          </div>

          <div />

          <div className="cm-dashboard-control-rail__actions">
            <BlockDropdown
              variant="header"
              value={globalNetworkFilter}
              options={networkOptions}
              onChange={onNetworkFilterChange}
              ariaLabel="Filter by Network"
              align="end"
            />

            <BlockDropdown
              variant="header"
              value={sourceFilter}
              options={SOURCE_OPTIONS}
              onChange={setSourceFilter}
              ariaLabel="Filter by Revenue Source"
              align="end"
            />

            <BlockDropdown
              variant="header"
              value={dateWindow}
              options={DATE_WINDOW_OPTIONS}
              onChange={setDateWindow}
              ariaLabel="Select Date Range"
              align="end"
            />

            {onRefresh && (
              <Tooltip title="Sync Revenue" description="Refresh stream & license metrics">
                <button
                  type="button"
                  className="cm-control-icon-button"
                  onClick={onRefresh}
                  disabled={isRefreshing}
                  aria-label="Sync revenue"
                >
                  <RotateCcw size={13} className={isRefreshing ? 'spin-icon' : ''} />
                </button>
              </Tooltip>
            )}
          </div>
        </header>
      )}

      {isMobile && (
        <div className="cm-mobile-pane-tabs" role="tablist" aria-label="Dashboard chart section">
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'chart'}
            className={`cm-mobile-pane-tab ${mobilePane === 'chart' ? 'active' : ''}`}
            onClick={() => setMobilePane('chart')}
          >
            <Activity size={12} />
            <span>TIMELINE</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'songs'}
            className={`cm-mobile-pane-tab ${mobilePane === 'songs' ? 'active' : ''}`}
            onClick={() => setMobilePane('songs')}
          >
            <Music2 size={12} />
            <span>TRACKS</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'feed'}
            className={`cm-mobile-pane-tab ${mobilePane === 'feed' ? 'active' : ''}`}
            onClick={() => setMobilePane('feed')}
          >
            <Radio size={12} />
            <span>ACTIVITY</span>
          </button>
        </div>
      )}

      {(!isMobile || mobilePane === 'chart') && (
        <TimelineChart
          timeSeriesData={timeSeriesData}
          topPlaysSongs={topPlaysSongs}
          topStreamedSongs={topStreamedSongs}
          totalSongsCount={normalizedSongs.length}
          overviewStats={overviewStats}
          chartView={chartView}
          onChartViewChange={setChartView}
          isMobile={isMobile}
          focused={focusedBlock === 'chart'}
          onToggleFocus={() => toggleFocus('chart')}
        />
      )}

      {(!isMobile || mobilePane === 'songs') && (
        <SongsBlock
          songs={normalizedSongs}
          focused={focusedBlock === 'songs'}
          isMobile={isMobile}
          onToggleFocus={() => toggleFocus('songs')}
          onSelectSong={onSelectSong}
        />
      )}

      {(!isMobile || mobilePane === 'feed') && (
        <ActivityFeed
          events={unifiedEvents}
          focused={focusedBlock === 'feed'}
          isMobile={isMobile}
          onToggleFocus={() => toggleFocus('feed')}
        />
      )}
    </div>
  );
}

export default Earn;
