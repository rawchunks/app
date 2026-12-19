import { useMemo, useState } from 'react';
import { ArrowUpDown, Maximize2, Minimize2, Search } from 'lucide-react';
import { Badges as GenreBadges } from '@/components/songs/tags';
import { BlockDropdown } from '@/components/ui/dropdown';
import { Pages } from '@/components/ui/pages';
import { Tooltip } from '@/components/ui/tooltip';
import { ms as formatMs, usd as formatUsd } from '@/lib/format';
import type { Song } from '@/lib/schema';
import { GenreBreakdown } from './genres';
import {
  GENRE_METRIC_OPTIONS,
  SONGS_SORT_OPTIONS,
  SONGS_VIEW_OPTIONS,
  ratioTone,
  type GenreMetric,
  type NormalizedSongRow,
  type SongsSortKey,
  type SongsView,
} from './types';

export interface SongsBlockProps {
  songs: NormalizedSongRow[];
  focused: boolean;
  isMobile: boolean;
  onToggleFocus: () => void;
  onSelectSong?: (song: Song) => void;
}

export function SongsBlock({
  songs,
  focused,
  isMobile,
  onToggleFocus,
  onSelectSong,
}: SongsBlockProps) {
  const [songsView, setSongsView] = useState<SongsView>('songs');
  const [songsSort, setSongsSort] = useState<SongsSortKey>('profit');
  const [songsQuery, setSongsQuery] = useState('');
  const [genreMetric, setGenreMetric] = useState<GenreMetric>('profit');

  const sortedSongs = useMemo(() => {
    const q = songsQuery.trim().toLowerCase();
    const filtered = q
      ? songs.filter(
          (r) =>
            r.title.toLowerCase().includes(q) ||
            r.genreLabel.toLowerCase().includes(q) ||
            r.networkLabel.toLowerCase().includes(q),
        )
      : songs;

    return [...filtered].sort((a, b) => {
      switch (songsSort) {
        case 'profit':
          return b.profitUsd - a.profitUsd || b.rawPlays - a.rawPlays;
        case 'plays':
          return b.rawPlays - a.rawPlays || b.profitUsd - a.profitUsd;
        case 'streamed':
          return b.streamedMs - a.streamedMs || b.rawPlays - a.rawPlays;
        case 'ratio':
          return b.ratioPct - a.ratioPct || b.rawPlays - a.rawPlays;
        case 'recent':
          return (b.lastPlayedAt || 0) - (a.lastPlayedAt || 0);
        case 'genre':
          return a.genre.localeCompare(b.genre) || b.profitUsd - a.profitUsd;
        default:
          return 0;
      }
    });
  }, [songs, songsQuery, songsSort]);

  const showExtendedCols = focused && !isMobile;
  const showMobileRatio = isMobile;
  const layoutMode = showExtendedCols ? 'extended' : showMobileRatio ? 'mobile' : 'compact';

  return (
    <section
      className="earn-block"
      data-block="songs"
      data-focused={focused ? 'true' : 'false'}
    >
      <header className="earn-block__header">
        <BlockDropdown
          value={songsView}
          options={SONGS_VIEW_OPTIONS}
          onChange={setSongsView}
          ariaLabel="Songs breakdown view"
        />

        <div className="earn-block__header-side">
          {songsView === 'songs' ? (
            <>
              {(focused || isMobile) && (
                <label className="earn-usage-search" aria-label="Filter songs">
                  <Search className="earn-usage-search__icon" />
                  <input
                    type="search"
                    className="earn-usage-search__input"
                    placeholder="Filter songs…"
                    value={songsQuery}
                    onChange={(e) => setSongsQuery(e.target.value)}
                  />
                </label>
              )}
              <BlockDropdown
                value={songsSort}
                options={SONGS_SORT_OPTIONS}
                onChange={setSongsSort}
                ariaLabel="Sort songs"
                align="end"
                chevron={false}
                triggerIcon={ArrowUpDown}
              />
            </>
          ) : (
            <BlockDropdown
              value={genreMetric}
              options={GENRE_METRIC_OPTIONS}
              onChange={setGenreMetric}
              ariaLabel="Genre metric"
              align="end"
            />
          )}
          {!isMobile && (
            <Tooltip title={focused ? 'Restore layout' : 'Expand tracks'}>
              <button
                type="button"
                className="earn-block-expand-btn"
                onClick={onToggleFocus}
                aria-label={focused ? 'Restore tracks panel size' : 'Expand tracks panel'}
                aria-pressed={focused}
              >
                {focused ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              </button>
            </Tooltip>
          )}
        </div>
      </header>

      <div className="earn-block__body">
        {songsView === 'songs' ? (
          sortedSongs.length === 0 ? (
            <div className="earn-block__empty">No songs match filter</div>
          ) : (
            <div
              className="earn-songs-table"
              data-mode={layoutMode}
              role="table"
              aria-label="Songs performance"
            >
              <div className="earn-songs-head" role="row">
                <div className="earn-songs-th" role="columnheader">
                  <Tooltip title="SONG" description="Click any row to play or pause track" position="top">
                    <span>SONG</span>
                  </Tooltip>
                </div>
                <div className="earn-songs-th is-right" role="columnheader">
                  <Tooltip
                    title="PROFIT"
                    description="Net creator royalties (80% share) from streams and licenses"
                    position="top"
                  >
                    <span>PROFIT</span>
                  </Tooltip>
                </div>
                <div className="earn-songs-th is-right" role="columnheader">
                  <Tooltip title="PLAYS" description="Recorded public stream plays" position="top">
                    <span>PLAYS</span>
                  </Tooltip>
                </div>
                {showExtendedCols && (
                  <>
                    <div className="earn-songs-th is-right" role="columnheader">
                      <Tooltip
                        title="STREAMED"
                        description="Total recorded listening duration"
                        position="top"
                      >
                        <span>STREAMED</span>
                      </Tooltip>
                    </div>
                    <div className="earn-songs-th is-right" role="columnheader">
                      <Tooltip
                        title="RATIO"
                        description="Average % of track duration streamed per play"
                        position="top"
                      >
                        <span>RATIO</span>
                      </Tooltip>
                    </div>
                    <div className="earn-songs-th is-right" role="columnheader">
                      <Tooltip
                        title="GENRE"
                        description="Track genres (hover badge to view full list)"
                        position="top"
                      >
                        <span>GENRE</span>
                      </Tooltip>
                    </div>
                  </>
                )}
                {showMobileRatio && (
                  <div className="earn-songs-th is-right" role="columnheader">
                    <Tooltip
                      title="RATIO"
                      description="Average % of track duration streamed per play"
                      position="top"
                    >
                      <span>RATIO</span>
                    </Tooltip>
                  </div>
                )}
              </div>

              <Pages
                items={sortedSongs}
                capacity={{
                  itemHeight: isMobile ? 42 : 40,
                  gap: 0,
                  min: 1,
                  orientation: 'vertical',
                }}
                resetKey={`${songsSort}:${songsQuery}`}
                label="songs"
                pageClassName="earn-songs-body"
                renderItem={(row) => {
                  const coverSrc =
                    row.song?.image && row.song.image.trim() !== ''
                      ? row.song.image
                      : '/branding/mark.svg';
                  const isFallback = coverSrc === '/branding/mark.svg';
                  const clickable = Boolean(row.song && onSelectSong);

                  return (
                    <div
                      key={row.songId}
                      role="row"
                      tabIndex={clickable ? 0 : undefined}
                      className={`earn-songs-row${clickable ? ' is-clickable' : ''}`}
                      onClick={() => {
                        if (row.song && onSelectSong) onSelectSong(row.song);
                      }}
                      onKeyDown={(e) => {
                        if (clickable && (e.key === 'Enter' || e.key === ' ')) {
                          e.preventDefault();
                          if (row.song && onSelectSong) onSelectSong(row.song);
                        }
                      }}
                    >
                      <div className="earn-songs-cell" role="cell">
                        <Tooltip
                          title={row.title}
                          description={`Genres: ${row.genreLabel} · ${row.networkLabel}`}
                          position="top"
                          style={{ display: 'flex', minWidth: 0, maxWidth: '100%', width: '100%' }}
                        >
                          <div className="earn-usage-song">
                            <img
                              src={coverSrc}
                              alt={row.title}
                              className={`earn-usage-song__icon${isFallback ? ' earn-usage-song__icon--fallback' : ''}`}
                              onError={(e) => {
                                const target = e.currentTarget;
                                if (!target.src.endsWith('/branding/mark.svg')) {
                                  target.src = '/branding/mark.svg';
                                  target.classList.add('earn-usage-song__icon--fallback');
                                }
                              }}
                            />
                            <div className="earn-usage-song__name">
                              <span className="earn-usage-song__id">{row.title}</span>
                            </div>
                          </div>
                        </Tooltip>
                      </div>

                      <div className="earn-songs-cell is-right" role="cell">
                        <span className="earn-usage-cost">{formatUsd(row.profitUsd)}</span>
                      </div>

                      <div className="earn-songs-cell is-right earn-songs-num" role="cell">
                        {Number(row.rawPlays || 0).toLocaleString()}
                      </div>

                      {showExtendedCols && (
                        <>
                          <div className="earn-songs-cell is-right earn-songs-num" role="cell">
                            {formatMs(Number(row.streamedMs || 0))}
                          </div>
                          <div className="earn-songs-cell is-right" role="cell">
                            <span
                              className="earn-usage-success"
                              data-tone={ratioTone(row.ratioPct)}
                            >
                              {row.ratioPct.toFixed(1)}%
                            </span>
                          </div>
                          <div className="earn-songs-cell is-right" role="cell">
                            <GenreBadges
                              genres={row.allGenres}
                              isMobile={isMobile}
                              align="right"
                            />
                          </div>
                        </>
                      )}

                      {showMobileRatio && (
                        <div className="earn-songs-cell is-right" role="cell">
                          <span
                            className="earn-usage-success"
                            data-tone={ratioTone(row.ratioPct)}
                          >
                            {row.ratioPct.toFixed(1)}%
                          </span>
                        </div>
                      )}
                    </div>
                  );
                }}
              />
            </div>
          )
        ) : (
          <GenreBreakdown
            songs={songs}
            genreMetric={genreMetric}
            focused={focused}
            isMobile={isMobile}
          />
        )}
      </div>
    </section>
  );
}
