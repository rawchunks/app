import { useMemo } from 'react';
import { type ColDef, type ICellRendererParams } from 'ag-grid-community';
import { AgGridReact } from 'ag-grid-react';
import { Tooltip } from '@/components/ui/tooltip';
import { ms as formatMs, usd as formatUsd } from '@/lib/format';
import { DEFAULT_AG_COL_DEF, readChartTheme } from './grid';
import {
  aggregateGenreBreakdown,
  formatSharePlays,
  getGenreRowId,
  type GenreMetric,
  type GenreSlice,
  type NormalizedSongRow,
} from './types';

export interface GenreBreakdownProps {
  songs: NormalizedSongRow[];
  genreMetric: GenreMetric;
  focused: boolean;
  isMobile: boolean;
}

export function GenreBreakdown({
  songs,
  genreMetric,
  focused,
  isMobile,
}: GenreBreakdownProps) {
  const palette = useMemo(() => readChartTheme().palette, []);

  const genreSlices = useMemo<GenreSlice[]>(
    () => aggregateGenreBreakdown(songs, genreMetric, palette),
    [songs, genreMetric, palette],
  );

  const genreDetailCols = useMemo<ColDef<GenreSlice>[]>(
    () => [
      {
        headerName: 'Genre',
        field: 'genre',
        flex: 1,
        cellRenderer: (params: ICellRendererParams<GenreSlice>) => {
          const s = params.data;
          if (!s) return null;
          const playsText = formatSharePlays(s.plays);
          return (
            <div className="earn-modality-detail__row">
              <Tooltip
                title={s.genre}
                description={`${s.songCount} ${s.songCount === 1 ? 'song' : 'songs'} · ${formatUsd(s.profitUsd)} · ${playsText} plays · ${formatMs(s.streamedMs)}`}
                position="top"
                style={{ display: 'inline-flex', minWidth: 0, maxWidth: '100%' }}
              >
                <span className="earn-modality-detail__name">
                  <span className="earn-modality-legend__dot" style={{ background: s.color }} />
                  {s.genre}
                </span>
              </Tooltip>
              <span className="earn-modality-detail__stats">
                <span data-tone="primary">{formatUsd(s.profitUsd)}</span>
                <span>{playsText} plays</span>
                <span>{formatMs(s.streamedMs)}</span>
                <span data-tone="emerald">{s.avgRatioPct.toFixed(1)}%</span>
              </span>
            </div>
          );
        },
      },
    ],
    [],
  );

  if (genreSlices.length === 0) {
    return <div className="earn-block__empty">No genre activity in window</div>;
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 'clamp(0.28rem, 0.7cqi, 0.45rem)',
        flex: '1 1 auto',
        minHeight: 0,
      }}
      onClick={(e) => {
        if (focused) e.stopPropagation();
      }}
    >
      <div className="earn-modality-bar" role="img" aria-label="Songs by genre">
        {genreSlices.map((s) => (
          <Tooltip
            key={s.genre}
            title={s.genre}
            description={`${formatUsd(s.profitUsd)} · ${formatSharePlays(s.plays)} plays · ${formatMs(s.streamedMs)} (${s.pct.toFixed(1)}%)`}
            position="top"
            style={{
              display: 'flex',
              width: `${Math.max(s.pct, 4)}%`,
              height: '100%',
              minWidth: 0,
            }}
          >
            <div
              className="earn-modality-bar__segment"
              style={{
                width: '100%',
                background: s.color,
              }}
            >
              {s.pct >= 12 ? `${s.pct.toFixed(0)}%` : ''}
            </div>
          </Tooltip>
        ))}
      </div>

      <div className="earn-modality-legend">
        {genreSlices.map((s) => (
          <Tooltip
            key={s.genre}
            title={s.genre}
            description={`${s.songCount} ${s.songCount === 1 ? 'song' : 'songs'} · ${formatUsd(s.profitUsd)} · ${formatSharePlays(s.plays)} plays · ${formatMs(s.streamedMs)} (${s.pct.toFixed(1)}%)`}
            position="top"
            style={{ display: 'inline-flex', minWidth: 0 }}
          >
            <div className="earn-modality-legend__item">
              <span className="earn-modality-legend__dot" style={{ background: s.color }} />
              <span className="earn-modality-legend__name">{s.genre}</span>
              <span style={{ color: 'var(--primary)', fontWeight: 700 }}>
                {genreMetric === 'profit'
                  ? formatUsd(s.profitUsd)
                  : genreMetric === 'plays'
                    ? formatSharePlays(s.plays)
                    : formatMs(s.streamedMs)}
              </span>
              <span style={{ opacity: 0.65 }}>({s.pct.toFixed(0)}%)</span>
            </div>
          </Tooltip>
        ))}
      </div>

      {(focused || isMobile) && (
        <div className="earn-ag-grid-wrap earn-ag-feed">
          <AgGridReact
            rowData={genreSlices}
            columnDefs={genreDetailCols}
            getRowId={getGenreRowId}
            suppressScrollOnNewData
            defaultColDef={DEFAULT_AG_COL_DEF}
            headerHeight={0}
            rowHeight={isMobile ? 36 : 38}
            pagination
            paginationAutoPageSize
            suppressCellFocus
            animateRows
          />
        </div>
      )}
    </div>
  );
}
