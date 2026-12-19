import { useMemo, useState } from 'react';
import type { AgBarSeriesOptions, AgCartesianChartOptions, AgChartOptions } from 'ag-charts-community';
import { AgCharts } from 'ag-charts-react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { BlockDropdown } from '@/components/ui/dropdown';
import { Tooltip } from '@/components/ui/tooltip';
import { ms as formatMs, usd as formatUsd } from '@/lib/format';
import { readChartTheme, renderTooltipHtml, type ChartThemeTokens } from './theme';
import {
  CHART_VIEW_OPTIONS,
  type ChartView,
  type NormalizedSongRow,
  type OverviewStats,
  type TimeSeriesBucket,
} from './types';

export interface TimelineChartProps {
  timeSeriesData: TimeSeriesBucket[];
  topPlaysSongs: NormalizedSongRow[];
  topStreamedSongs: NormalizedSongRow[];
  totalSongsCount: number;
  overviewStats: OverviewStats;
  chartView?: ChartView;
  onChartViewChange?: (view: ChartView) => void;
  isMobile: boolean;
  focused: boolean;
  onToggleFocus: () => void;
}

interface StackedBarDescriptor {
  topSongs: NormalizedSongRow[];
  slotKeys: readonly [
    keyof TimeSeriesBucket,
    keyof TimeSeriesBucket,
    keyof TimeSeriesBucket,
    keyof TimeSeriesBucket,
  ];
  totalKey: 'plays' | 'streamedMs';
  totalLabel: string;
  formatValue: (value: number) => string;
}

function buildStackedBarSeries(
  descriptor: StackedBarDescriptor,
  totalSongsCount: number,
  palette: ChartThemeTokens['palette'],
): AgBarSeriesOptions[] {
  const { topSongs, slotKeys, totalKey, totalLabel, formatValue } = descriptor;
  const slotLabels = [
    topSongs[0]?.title || 'Top #1',
    topSongs[1]?.title || 'Top #2',
    topSongs[2]?.title || 'Top #3',
    'Others',
  ] as const;

  const makeTooltip = ({ datum }: { datum: TimeSeriesBucket }) => {
    const rows: Array<{ label: string; value: string; color?: string; strong?: boolean }> = [];
    for (let i = 0; i < 3; i++) {
      if (topSongs[i]) {
        rows.push({
          label: slotLabels[i],
          value: formatValue(Number(datum[slotKeys[i]])),
          color: palette[i],
        });
      }
    }
    const othersVal = Number(datum[slotKeys[3]]);
    if (othersVal > 0 || totalSongsCount > 3) {
      rows.push({
        label: 'Others',
        value: formatValue(othersVal),
        color: palette[3],
      });
    }
    rows.push({
      label: totalLabel,
      value: formatValue(datum[totalKey]),
      strong: true,
    });
    return renderTooltipHtml(datum.label, rows);
  };

  return slotKeys.map((yKey, idx) => ({
    type: 'bar' as const,
    xKey: 'label',
    yKey: yKey as string,
    yName: slotLabels[idx],
    stacked: true,
    fill: palette[idx],
    strokeWidth: 0,
    cornerRadius: 2,
    tooltip: { renderer: makeTooltip },
  }));
}

export function TimelineChart({
  timeSeriesData,
  topPlaysSongs,
  topStreamedSongs,
  totalSongsCount,
  overviewStats,
  chartView: controlledChartView,
  onChartViewChange,
  isMobile,
  focused,
  onToggleFocus,
}: TimelineChartProps) {
  const [internalChartView, setInternalChartView] = useState<ChartView>('profit');
  const chartView = controlledChartView ?? internalChartView;
  const setChartView = onChartViewChange ?? setInternalChartView;
  const theme = useMemo(() => readChartTheme(), []);

  const chartBadgeLabel = useMemo(() => {
    if (chartView === 'profit') return formatUsd(overviewStats.totalProfitUsd);
    if (chartView === 'plays') return `${overviewStats.totalPlays.toLocaleString()} PLAYS`;
    if (chartView === 'streamed') return formatMs(overviewStats.totalStreamedMs);
    return `AVG ${overviewStats.avgRatioPct.toFixed(1)}%`;
  }, [chartView, overviewStats]);

  const agChartOptions = useMemo<AgChartOptions>(() => {
    const axisFontSize = 12;
    const baseOptions: Omit<AgCartesianChartOptions, 'series'> = {
      theme: {
        baseTheme: 'ag-default-dark' as const,
        params: {
          fontFamily: theme.fontFamily,
          fontSize: axisFontSize,
        },
      },
      background: { fill: 'transparent' },
      padding: { top: 8, right: 18, bottom: 4, left: 6 },
      data: timeSeriesData,
      legend: { enabled: false },
      axes: {
        x: {
          type: 'category' as const,
          line: { enabled: false },
          tick: { enabled: false },
          gridLine: { enabled: false },
          label: {
            color: theme.muted,
            fontFamily: theme.fontFamily,
            fontSize: axisFontSize,
            rotation: 0,
            collision: { alwaysShow: false },
          },
        },
        y: {
          type: 'number' as const,
          line: { enabled: false },
          tick: { enabled: false },
          gridLine: {
            enabled: true,
            style: [{ stroke: theme.gridStroke, lineDash: [3, 3] }],
          },
          label: {
            color: theme.muted,
            fontFamily: theme.fontFamily,
            fontSize: axisFontSize,
            formatter: ({ value }: { value: number }) => {
              if (chartView === 'profit') return formatUsd(value);
              if (chartView === 'streamed') return formatMs(value);
              if (chartView === 'ratio') return `${Math.round(value)}%`;
              return Math.round(value).toLocaleString();
            },
          },
        },
      },
    };

    if (chartView === 'profit') {
      return {
        ...baseOptions,
        series: [
          {
            type: 'area',
            xKey: 'label',
            yKey: 'royaltiesUsd',
            yName: 'Royalties',
            stroke: theme.primary,
            strokeWidth: 2,
            fill: theme.primary,
            fillOpacity: 0.11,
            interpolation: { type: 'smooth' },
            marker: {
              enabled: false,
              fill: theme.primary,
              stroke: theme.background,
              strokeWidth: 2,
              size: 6,
            },
            tooltip: {
              renderer: ({ datum }) =>
                renderTooltipHtml(datum.label, [
                  {
                    label: 'Royalties',
                    value: formatUsd(datum.royaltiesUsd),
                    color: theme.primary,
                  },
                  {
                    label: 'Platform fee',
                    value: formatUsd(datum.platformFeeUsd),
                    color: theme.accent,
                  },
                  {
                    label: 'Total',
                    value: formatUsd(datum.totalUsd),
                    strong: true,
                  },
                  {
                    label: 'Plays',
                    value: datum.plays.toLocaleString(),
                  },
                ]),
            },
          },
        ],
      };
    }

    if (chartView === 'plays' || chartView === 'streamed') {
      const descriptor: StackedBarDescriptor =
        chartView === 'plays'
          ? {
              topSongs: topPlaysSongs,
              slotKeys: ['playTop0', 'playTop1', 'playTop2', 'playOthers'],
              totalKey: 'plays',
              totalLabel: 'Total Plays',
              formatValue: (v) => v.toLocaleString(),
            }
          : {
              topSongs: topStreamedSongs,
              slotKeys: ['streamTop0', 'streamTop1', 'streamTop2', 'streamOthers'],
              totalKey: 'streamedMs',
              totalLabel: 'Total Streamed',
              formatValue: formatMs,
            };

      return {
        ...baseOptions,
        series: buildStackedBarSeries(descriptor, totalSongsCount, theme.palette),
      };
    }

    const makeRatioTooltip = ({ datum }: { datum: TimeSeriesBucket }) =>
      renderTooltipHtml(datum.label, [
        {
          label: 'Ratio',
          value: `${datum.ratioPct.toFixed(1)}%`,
          color: theme.primary,
          strong: true,
        },
        {
          label: 'Average (AVG.)',
          value: `${datum.avgRatioPct.toFixed(1)}%`,
          color: theme.muted,
        },
      ]);

    return {
      ...baseOptions,
      series: [
        {
          type: 'line',
          xKey: 'label',
          yKey: 'ratioPct',
          yName: 'Ratio (%)',
          stroke: theme.primary,
          strokeWidth: 2,
          interpolation: { type: 'smooth' },
          marker: {
            enabled: false,
            fill: theme.primary,
            stroke: theme.background,
            strokeWidth: 2,
            size: 5,
          },
          tooltip: { renderer: makeRatioTooltip },
        },
        {
          type: 'line',
          xKey: 'label',
          yKey: 'avgRatioPct',
          yName: 'Average (AVG.)',
          stroke: theme.muted,
          strokeWidth: 1.5,
          lineDash: [4, 3],
          marker: { enabled: false },
          tooltip: { renderer: makeRatioTooltip },
        },
      ],
    };
  }, [chartView, timeSeriesData, topPlaysSongs, topStreamedSongs, totalSongsCount, theme]);

  const stackedLegendSongs = chartView === 'plays' ? topPlaysSongs : topStreamedSongs;

  return (
    <section
      className="earn-block"
      data-block="chart"
      data-focused={focused ? 'true' : 'false'}
    >
      <header className="earn-block__header">
        <BlockDropdown
          value={chartView}
          options={CHART_VIEW_OPTIONS}
          onChange={setChartView}
          ariaLabel="Chart metric"
        />
        <div className="earn-block__header-side">
          <span className="earn-block__badge">{chartBadgeLabel}</span>
          {!isMobile && (
            <Tooltip title={focused ? 'Restore layout' : 'Expand timeline'}>
              <button
                type="button"
                className="earn-block-expand-btn"
                onClick={onToggleFocus}
                aria-label={focused ? 'Restore timeline size' : 'Expand timeline panel'}
                aria-pressed={focused}
              >
                {focused ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              </button>
            </Tooltip>
          )}
        </div>
      </header>

      <div className="earn-block__body">
        <div className="earn-chart-frame">
          <div className="earn-chart-canvas">
            <AgCharts options={agChartOptions} />
          </div>

          {(focused || isMobile) && chartView !== 'profit' && (
            <div className="earn-chart-legend">
              {(chartView === 'plays' || chartView === 'streamed') && (
                <>
                  {stackedLegendSongs.map((s, i) => (
                    <Tooltip
                      key={s.songId}
                      title={s.title}
                      description={
                        chartView === 'plays'
                          ? `${s.rawPlays.toLocaleString()} plays · Genres: ${s.genreLabel}`
                          : `${formatMs(s.streamedMs)} streamed · Genres: ${s.genreLabel}`
                      }
                      position="top"
                      style={{ display: 'inline-flex' }}
                    >
                      <span className="earn-chart-legend__item">
                        <span
                          className="earn-chart-legend__dot"
                          style={{ background: theme.palette[i] }}
                        />
                        {s.title}
                      </span>
                    </Tooltip>
                  ))}
                  {totalSongsCount > 3 && (
                    <span className="earn-chart-legend__item">
                      <span
                        className="earn-chart-legend__dot"
                        style={{ background: theme.palette[3] }}
                      />
                      Others
                    </span>
                  )}
                </>
              )}

              {chartView === 'ratio' && (
                <>
                  <span className="earn-chart-legend__item">
                    <span className="earn-chart-legend__dot" style={{ background: theme.primary }} />
                    Ratio (%)
                  </span>
                  <span className="earn-chart-legend__item">
                    <span className="earn-chart-legend__dot" style={{ background: theme.muted }} />
                    AVG. ({overviewStats.avgRatioPct.toFixed(1)}%)
                  </span>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
