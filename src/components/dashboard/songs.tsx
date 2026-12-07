import { useCallback, useMemo, useState } from 'react';
import { type ColDef, type ICellRendererParams } from 'ag-grid-community';
import { AgGridReact } from 'ag-grid-react';
import { ArrowUpDown, Maximize2, Minimize2, Search } from 'lucide-react';
import { Badges as GenreBadges } from '@/components/songs/tags';
import { BlockDropdown } from '@/components/ui/dropdown';
import { Tooltip } from '@/components/ui/tooltip';
import { ms as formatMs, usd as formatUsd } from '@/lib/format';
import type { Song } from '@/lib/schema';
import { GenreBreakdown } from './genres';
import { AgHeaderTooltip, DEFAULT_AG_COL_DEF } from './grid';
import {
  GENRE_METRIC_OPTIONS,
  SONGS_SORT_OPTIONS,
  SONGS_VIEW_OPTIONS,
  getSongRowId,
  ratioTone,
  type GenreMetric,
  type NormalizedSongRow,
  type SongsSortKey,
  type SongsView,
} from './types';

function createRatioColumn(width: number): ColDef<NormalizedSongRow> {
  return {
    headerName: 'RATIO',
    headerComponent: AgHeaderTooltip,
    headerComponentParams: {
      tooltip: 'Average % of track duration streamed per play',
      align: 'right',
    },
    field: 'ratioPct',
    width,
    headerClass: 'earn-ag-right',
    cellClass: 'earn-ag-right',
    cellRenderer: (params: ICellRendererParams<NormalizedSongRow>) => {
      const pct = params.data?.ratioPct ?? 0;
      return (
        <span className="earn-usage-success" data-tone={ratioTone(pct)}>
          {pct.toFixed(1)}%
        </span>
      );
    },
  };
}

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

  const handleSongRowClicked = useCallback(
    <T extends { song?: Song }>(e: { data?: T }) => {
      if (e.data?.song && onSelectSong) {
        onSelectSong(e.data.song);
      }
    },
    [onSelectSong],
  );

  const songsColumnDefs = useMemo<ColDef<NormalizedSongRow>[]>(() => {
    const cols: ColDef<NormalizedSongRow>[] = [
      {
        headerName: 'SONG',
        headerComponent: AgHeaderTooltip,
        headerComponentParams: {
          tooltip: 'Click any row to play or pause track',
          align: 'left',
        },
        field: 'title',
        flex: 1.6,
        minWidth: isMobile ? 105 : 130,
        cellRenderer: (params: ICellRendererParams<NormalizedSongRow>) => {
          const row = params.data;
          if (!row) return null;
          const coverSrc =
            row.song?.image && row.song.image.trim() !== ''
              ? row.song.image
              : '/branding/mark.svg';
          const isFallback = coverSrc === '/branding/mark.svg';
          return (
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
          );
        },
      },
      {
        headerName: 'PROFIT',
        headerComponent: AgHeaderTooltip,
        headerComponentParams: {
          tooltip: 'Net creator royalties (80% share) from streams and licenses',
          align: 'right',
        },
        field: 'profitUsd',
        width: isMobile ? 76 : 88,
        headerClass: 'earn-ag-right',
        cellClass: 'earn-ag-right',
        cellRenderer: (params: ICellRendererParams<NormalizedSongRow>) =>
          params.data ? (
            <span className="earn-usage-cost">{formatUsd(params.data.profitUsd)}</span>
          ) : null,
      },
      {
        headerName: 'PLAYS',
        headerComponent: AgHeaderTooltip,
        headerComponentParams: {
          tooltip: 'Recorded public stream plays',
          align: 'right',
        },
        field: 'rawPlays',
        width: isMobile ? 58 : 74,
        headerClass: 'earn-ag-right',
        cellClass: 'earn-ag-right',
        valueFormatter: (p) => Number(p.value || 0).toLocaleString(),
      },
    ];

    if (focused && !isMobile) {
      cols.push(
        {
          headerName: 'STREAMED',
          headerComponent: AgHeaderTooltip,
          headerComponentParams: {
            tooltip: 'Total recorded listening duration',
            align: 'right',
          },
          field: 'streamedMs',
          width: 96,
          headerClass: 'earn-ag-right',
          cellClass: 'earn-ag-right',
          valueFormatter: (p) => formatMs(Number(p.value || 0)),
        },
        createRatioColumn(72),
        {
          headerName: 'GENRE',
          headerComponent: AgHeaderTooltip,
          headerComponentParams: {
            tooltip: 'Track genres (hover badge to view full list)',
            align: 'right',
          },
          field: 'genreLabel',
          width: 196,
          headerClass: 'earn-ag-right',
          cellClass: 'earn-ag-right',
          cellRenderer: (params: ICellRendererParams<NormalizedSongRow>) =>
            params.data ? (
              <GenreBadges
                genres={params.data.allGenres}
                isMobile={isMobile}
                align="right"
              />
            ) : null,
        },
      );
    } else if (isMobile) {
      cols.push(createRatioColumn(64));
    }

    return cols;
  }, [focused, isMobile]);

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
            <div className="earn-ag-grid-wrap earn-ag-clickable-rows">
              <AgGridReact
                rowData={sortedSongs}
                columnDefs={songsColumnDefs}
                getRowId={getSongRowId}
                suppressScrollOnNewData
                defaultColDef={DEFAULT_AG_COL_DEF}
                headerHeight={isMobile ? 28 : 30}
                rowHeight={isMobile ? 42 : 40}
                pagination
                paginationAutoPageSize
                suppressCellFocus
                animateRows
                onRowClicked={handleSongRowClicked}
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
