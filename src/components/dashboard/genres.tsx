import { useMemo } from 'react';
import { Pages } from '@/components/ui/pages';
import { Tooltip } from '@/components/ui/tooltip';
import { ms as formatMs, usd as formatUsd } from '@/lib/format';
import { readChartTheme } from './theme';
import {
  aggregateGenreBreakdown,
  formatSharePlays,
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
        <Pages
          items={genreSlices}
          capacity={{
            itemHeight: isMobile ? 38 : 40,
            gap: 4,
            min: 1,
            orientation: 'vertical',
          }}
          resetKey={genreMetric}
          label="genres"
          pageClassName="earn-modality-detail-list"
          renderItem={(s) => {
            const playsText = formatSharePlays(s.plays);
            return (
              <div key={s.genre} className="earn-modality-detail__row">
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
          }}
        />
      )}
    </div>
  );
}
