import React, { useMemo, useState } from 'react';
import { Activity, Music2, Radio } from 'lucide-react';
import { useMobile } from '@/hooks/use-viewport';
import './theme';
import { ActivityFeed } from './feed';
import { SongsBlock } from './songs';
import { TimelineChart } from './timeline';
import {
  buildTimeSeries,
  computeOverviewStats,
  enrichEvents,
  normalizeSongs,
  useAnchorNow,
  windowDurationMs,
  type BlockId,
  type ChartView,
  type DateWindow,
  type EarnChartsProps,
  type RevenueSourceFilter,
} from './types';

export const Earn: React.FC<EarnChartsProps> = ({
  songs,
  songMetrics,
  events = [],
  globalNetworkFilter,
  dateWindow: controlledDateWindow,
  sourceFilter: controlledSourceFilter,
  chartView: controlledChartView,
  onChartViewChange,
  refreshToken = 0,
  onSelectSong,
}) => {
  const isMobile = useMobile(768);
  const [focusedBlock, setFocusedBlock] = useState<BlockId | null>(null);
  const [mobilePane, setMobilePane] = useState<BlockId>('chart');
  const [internalChartView, setInternalChartView] = useState<ChartView>('profit');

  const dateWindow: DateWindow = controlledDateWindow ?? '30d';
  const sourceFilter: RevenueSourceFilter = controlledSourceFilter ?? 'all';
  const chartView = controlledChartView ?? internalChartView;
  const setChartView = onChartViewChange ?? setInternalChartView;

  const toggleFocus = (id: BlockId) => {
    setFocusedBlock((prev) => (prev === id ? null : id));
  };

  const anchorNow = useAnchorNow(dateWindow, events, songs, songMetrics, refreshToken);
  const windowCutoffMs = anchorNow - windowDurationMs(dateWindow);

  const normalizedSongs = useMemo(
    () => normalizeSongs(songs, songMetrics, globalNetworkFilter, sourceFilter),
    [songs, songMetrics, globalNetworkFilter, sourceFilter],
  );

  const unifiedEvents = useMemo(
    () => enrichEvents(events, normalizedSongs, globalNetworkFilter, sourceFilter, windowCutoffMs),
    [events, normalizedSongs, globalNetworkFilter, sourceFilter, windowCutoffMs],
  );

  const topPlaysSongs = useMemo(
    () =>
      [...normalizedSongs]
        .sort((a, b) => b.rawPlays - a.rawPlays || b.profitUsd - a.profitUsd)
        .slice(0, 3),
    [normalizedSongs],
  );

  const topStreamedSongs = useMemo(
    () =>
      [...normalizedSongs]
        .sort((a, b) => b.streamedMs - a.streamedMs || b.rawPlays - a.rawPlays)
        .slice(0, 3),
    [normalizedSongs],
  );

  const timeSeriesData = useMemo(
    () =>
      buildTimeSeries(
        dateWindow,
        anchorNow,
        windowCutoffMs,
        unifiedEvents,
        topPlaysSongs,
        topStreamedSongs,
      ),
    [dateWindow, anchorNow, windowCutoffMs, unifiedEvents, topPlaysSongs, topStreamedSongs],
  );

  const overviewStats = useMemo(
    () => computeOverviewStats(normalizedSongs),
    [normalizedSongs],
  );

  return (
    <div
      className="earn-charts"
      data-focus={isMobile ? undefined : (focusedBlock ?? undefined)}
      data-mobile-pane={isMobile ? mobilePane : undefined}
      data-rail="hidden"
    >
      {isMobile && (
        <div className="earn-mobile-pane-tabs" role="tablist" aria-label="Dashboard chart section">
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'chart'}
            className={`earn-mobile-pane-tab ${mobilePane === 'chart' ? 'active' : ''}`}
            onClick={() => setMobilePane('chart')}
          >
            <Activity size={12} />
            <span>TIMELINE</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'songs'}
            className={`earn-mobile-pane-tab ${mobilePane === 'songs' ? 'active' : ''}`}
            onClick={() => setMobilePane('songs')}
          >
            <Music2 size={12} />
            <span>TRACKS</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'feed'}
            className={`earn-mobile-pane-tab ${mobilePane === 'feed' ? 'active' : ''}`}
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
};

export default Earn;
