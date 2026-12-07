import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  Check,
  ChevronDown,
  ChevronRight,
  Disc3,
  Heart,
  Music,
  RotateCcw,
  Search,
  SlidersHorizontal,
  User,
  UserCheck,
  UserPlus,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Pager } from '@/components/ui/pager';
import { Popover } from '@/components/ui/popover';
import { Tooltip } from '@/components/ui/tooltip';
import { usePager } from '@/hooks/use-pager';
import type { Album } from '@/lib/schema';
import { creatorSlug, filterCreatorGroups, type CreatorGroup } from './groups';

export interface FiltersProps {
  filters: MarketFiltersController;
  likedCount: number;
  followingCount: number;
  selectedCreator: string | null;
  selectedCreatorLabel: string | null;
  onSelectCreator: (slug: string | null) => void;
  creatorGroups: readonly CreatorGroup[];
  uniqueGenres: readonly string[];
  selectedAlbum: Album | null;
  hasActiveFilters: boolean;
  onClearAll: () => void;
}

export function useMarketFilters() {
  const [selectedGenres, setSelectedGenres] = useState<string[]>([]);
  const [selectedAlbumId, setSelectedAlbumId] = useState<string | null>(null);
  const [likedOnly, setLikedOnly] = useState(false);
  const [followingOnly, setFollowingOnly] = useState(false);
  const [order, setOrder] = useState<'latest' | 'oldest'>('latest');
  const [search, setSearch] = useState('');
  const [creatorOpen, setCreatorOpen] = useState(false);
  const [genreOpen, setGenreOpen] = useState(false);

  const toggleGenre = useCallback((genre: string) => {
    setSelectedGenres((prev) => {
      const lower = genre.toLowerCase();
      return prev.some((g) => g.toLowerCase() === lower)
        ? prev.filter((g) => g.toLowerCase() !== lower)
        : [...prev, genre];
    });
  }, []);

  const clear = useCallback(() => {
    setSelectedGenres([]);
    setSelectedAlbumId(null);
    setLikedOnly(false);
    setFollowingOnly(false);
    setSearch('');
    setOrder('latest');
  }, []);

  const hasFilterPills = Boolean(
    selectedGenres.length > 0 || selectedAlbumId || likedOnly || followingOnly || search.trim(),
  );
  const filterResetKey = `${selectedAlbumId ?? ''}|${likedOnly}|${followingOnly}|${selectedGenres.join(',')}|${search.trim()}|${order}`;

  return {
    search,
    setSearch,
    likedOnly,
    setLikedOnly,
    followingOnly,
    setFollowingOnly,
    order,
    setOrder,
    selectedGenres,
    setSelectedGenres,
    toggleGenre,
    selectedAlbumId,
    setSelectedAlbumId,
    creatorOpen,
    setCreatorOpen,
    genreOpen,
    setGenreOpen,
    hasFilterPills,
    filterResetKey,
    clear,
  };
}

export type MarketFiltersController = ReturnType<typeof useMarketFilters>;

const POPOVER_ROWS_PER_PAGE = 7;
const SHEET_GENRES_PER_PAGE = 12;

interface CreatorListProps {
  groups: readonly CreatorGroup[];
  query: string;
  onQueryChange: (value: string) => void;
  onChoose: (slug: string) => void;
  autoFocus?: boolean;
  iconSize?: number;
  optionRole?: 'option';
}

const CreatorList: React.FC<CreatorListProps> = ({
  groups,
  query,
  onQueryChange,
  onChoose,
  autoFocus = false,
  iconSize = 11,
  optionRole,
}) => {
  const filtered = useMemo(() => filterCreatorGroups(groups, query), [groups, query]);
  const pager = usePager(filtered, POPOVER_ROWS_PER_PAGE, query);

  return (
    <>
      <div className="market-popover-search">
        <Search size={iconSize} className="market-search-icon" />
        <input
          type="text"
          placeholder="FIND CREATOR STUDIO..."
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          className="market-popover-search-input"
          autoFocus={autoFocus}
        />
        {query && (
          <button
            type="button"
            className="market-filter-clear-btn"
            onClick={() => onQueryChange('')}
            aria-label="Clear creator search"
          >
            <X size={11} />
          </button>
        )}
      </div>

      <div className="market-popover-list">
        {pager.items.length === 0 ? (
          <div className="market-popover-empty">NONE</div>
        ) : (
          pager.items.map((g) => {
            const slug = creatorSlug(g);
            return (
              <button
                key={g.key}
                type="button"
                role={optionRole}
                aria-selected={optionRole ? false : undefined}
                className="market-popover-option"
                onClick={() => onChoose(slug)}
              >
                <span className="market-popover-option-text">{g.label}</span>
                <ChevronRight size={iconSize} className="market-popover-check" />
              </button>
            );
          })
        )}
      </div>

      <Pager
        page={pager.page}
        totalPages={pager.totalPages}
        onPageChange={pager.setPage}
        label="creators"
      />
    </>
  );
};

export const Filters: React.FC<FiltersProps> = ({
  filters,
  likedCount,
  followingCount,
  selectedCreator,
  selectedCreatorLabel,
  onSelectCreator,
  creatorGroups,
  uniqueGenres,
  selectedAlbum,
  hasActiveFilters,
  onClearAll,
}) => {
  const {
    search,
    setSearch: onSearchChange,
    likedOnly,
    setLikedOnly,
    followingOnly,
    setFollowingOnly,
    order,
    setOrder: onOrderChange,
    selectedGenres,
    setSelectedGenres,
    toggleGenre: onToggleGenre,
    setSelectedAlbumId,
    creatorOpen,
    setCreatorOpen: onCreatorOpenChange,
    genreOpen,
    setGenreOpen: onGenreOpenChange,
    hasFilterPills,
  } = filters;
  const onToggleLiked = () => setLikedOnly((prev) => !prev);
  const onToggleFollowing = () => setFollowingOnly((prev) => !prev);
  const onClearGenres = () => setSelectedGenres([]);
  const onClearAlbum = () => setSelectedAlbumId(null);
  const [creatorQuery, setCreatorQuery] = useState('');
  const [genreQuery, setGenreQuery] = useState('');
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const creatorTriggerRef = useRef<HTMLButtonElement>(null);
  const genreTriggerRef = useRef<HTMLButtonElement>(null);
  const mobileFiltersTriggerRef = useRef<HTMLButtonElement>(null);

  const filteredGenres = useMemo(() => {
    const q = genreQuery.trim().toLowerCase();
    if (!q) return uniqueGenres;
    return uniqueGenres.filter((g) => g.toLowerCase().includes(q));
  }, [uniqueGenres, genreQuery]);

  const genrePager = usePager(filteredGenres, POPOVER_ROWS_PER_PAGE, genreQuery);
  const sheetGenrePager = usePager(uniqueGenres, SHEET_GENRES_PER_PAGE, mobileFiltersOpen);

  const activeFilterCount =
    (likedOnly ? 1 : 0) +
    (followingOnly ? 1 : 0) +
    (selectedCreator ? 1 : 0) +
    selectedGenres.length +
    (selectedAlbum ? 1 : 0) +
    (order === 'oldest' ? 1 : 0);

  return (
    <>
      {/* Filter & Command Bar */}
      <div
        className={`market-filter-bar ${Boolean(search) ? 'search-open' : ''}`}
        data-guide="market-toolbar"
      >
        {/* Search Input */}
        <div className={`market-filter-search ${Boolean(search) ? 'expanded' : ''}`}>
          <button
            type="button"
            className="profile-header-search-toggle market-search-toggle-btn"
            onClick={() => searchInputRef.current?.focus()}
            aria-label="Focus search"
          >
            <Search size={13} className="market-search-icon" />
          </button>
          <input
            ref={searchInputRef}
            type="text"
            placeholder="SEARCH TRACKS, TAGS, CREATORS..."
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            data-guide="market.search"
            className="market-search-input"
          />
          {search && (
            <Tooltip title="Clear Search">
              <button
                type="button"
                className="market-filter-clear-btn"
                onClick={() => onSearchChange('')}
                aria-label="Clear search"
              >
                <X size={12} />
              </button>
            </Tooltip>
          )}
        </div>

        {/* Mobile Unified Filters Sheet Trigger */}
        <button
          ref={mobileFiltersTriggerRef}
          type="button"
          className={`market-mobile-filters-btn ${activeFilterCount > 0 ? 'has-selection' : ''}`}
          onClick={() => setMobileFiltersOpen((prev) => !prev)}
          aria-expanded={mobileFiltersOpen}
          aria-label={activeFilterCount > 0 ? `Filters (${activeFilterCount} active)` : 'Filters'}
        >
          <SlidersHorizontal size={13} />
          <span>FILTERS</span>
          {activeFilterCount > 0 && (
            <span className="market-mobile-filters-count">{activeFilterCount}</span>
          )}
        </button>

        <Popover
          open={mobileFiltersOpen}
          onClose={() => setMobileFiltersOpen(false)}
          anchorRef={mobileFiltersTriggerRef}
          placement="bottom"
          align="end"
          mobileSheet
          sheetTitle="MARKET FILTERS"
          className="market-mobile-filters-sheet"
          role="dialog"
          ariaLabel="Market filters"
        >
          <div className="market-sheet-section">
            <span className="market-config-label">QUICK FILTERS</span>
            <div className="market-sheet-row">
              <button
                type="button"
                className={`market-quick-filter-btn liked ${likedOnly ? 'active' : ''}`}
                onClick={onToggleLiked}
                aria-pressed={likedOnly}
              >
                <Heart size={13} fill={likedOnly ? 'currentColor' : 'none'} />
                <span>LIKED ({likedCount})</span>
              </button>
              <button
                type="button"
                className={`market-quick-filter-btn following ${followingOnly ? 'active' : ''}`}
                onClick={onToggleFollowing}
                aria-pressed={followingOnly}
              >
                {followingOnly ? <UserCheck size={13} /> : <UserPlus size={13} />}
                <span>FOLLOWING ({followingCount})</span>
              </button>
            </div>
          </div>

          <div className="market-sheet-section">
            <span className="market-config-label">SORT ORDER</span>
            <div className="market-sheet-row">
              <button
                type="button"
                className={`market-config-pill ${order === 'latest' ? 'active' : ''}`}
                onClick={() => onOrderChange('latest')}
              >
                LATEST
              </button>
              <button
                type="button"
                className={`market-config-pill ${order === 'oldest' ? 'active' : ''}`}
                onClick={() => onOrderChange('oldest')}
              >
                OLDEST
              </button>
            </div>
          </div>

          <div className="market-sheet-section">
            <span className="market-config-label">CREATORS ({creatorGroups.length})</span>
            <CreatorList
              groups={creatorGroups}
              query={creatorQuery}
              onQueryChange={setCreatorQuery}
              iconSize={12}
              onChoose={(slug) => {
                onSelectCreator(slug);
                setMobileFiltersOpen(false);
                setCreatorQuery('');
              }}
            />
          </div>

          <div className="market-sheet-section">
            <span className="market-config-label">
              GENRES ({selectedGenres.length}/{uniqueGenres.length})
            </span>
            <div className="market-sheet-chips">
              {sheetGenrePager.items.map((g) => {
                const isSelected = selectedGenres.some(
                  (s) => s.toLowerCase() === g.toLowerCase(),
                );
                return (
                  <button
                    key={g}
                    type="button"
                    className={`market-config-pill ${isSelected ? 'active' : ''}`}
                    onClick={() => onToggleGenre(g)}
                  >
                    {g.toUpperCase()}
                  </button>
                );
              })}
            </div>
            <Pager
              page={sheetGenrePager.page}
              totalPages={sheetGenrePager.totalPages}
              onPageChange={sheetGenrePager.setPage}
              label="genres"
            />
          </div>

          <div className="market-sheet-footer">
            {hasActiveFilters && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  onClearAll();
                  setMobileFiltersOpen(false);
                }}
              >
                RESET ALL
              </Button>
            )}
            <Button variant="primary" size="sm" onClick={() => setMobileFiltersOpen(false)}>
              DONE
            </Button>
          </div>
        </Popover>

        {/* Filters cluster (Desktop) */}
        <div className="market-filter-selects">
          <Tooltip title={likedOnly ? 'Clear Liked Filter' : 'Filter by Liked Tracks'}>
            <button
              type="button"
              className={`market-quick-filter-btn liked ${likedOnly ? 'active' : ''}`}
              onClick={onToggleLiked}
              aria-pressed={likedOnly}
            >
              <Heart size={12} fill={likedOnly ? 'currentColor' : 'none'} />
              <span>LIKED</span>
              {likedCount > 0 && <span className="market-quick-count">{likedCount}</span>}
            </button>
          </Tooltip>

          <Tooltip title={followingOnly ? 'Clear Following Filter' : 'Filter by Followed Creators'}>
            <button
              type="button"
              className={`market-quick-filter-btn following ${followingOnly ? 'active' : ''}`}
              onClick={onToggleFollowing}
              aria-pressed={followingOnly}
            >
              {followingOnly ? <UserCheck size={12} /> : <UserPlus size={12} />}
              <span>FOLLOWING</span>
              {followingCount > 0 && <span className="market-quick-count">{followingCount}</span>}
            </button>
          </Tooltip>

          {/* Searchable Creator Combobox Popover */}
          <div className="market-select-wrap">
            <button
              ref={creatorTriggerRef}
              type="button"
              className={`market-popover-trigger ${selectedCreator ? 'has-selection' : ''} ${creatorOpen ? 'is-open' : ''}`}
              onClick={() => {
                onCreatorOpenChange(!creatorOpen);
                onGenreOpenChange(false);
              }}
              aria-label="Open Creator Studio"
              aria-expanded={creatorOpen}
            >
              <User size={13} className="market-select-icon" />
              <span className="market-popover-trigger-label">
                {selectedCreatorLabel
                  ? selectedCreatorLabel
                  : `CREATORS (${creatorGroups.length})`}
              </span>
              <ChevronDown size={12} className="market-popover-chevron" />
            </button>
            {selectedCreator && (
              <button
                type="button"
                className="market-filter-clear-badge"
                onClick={() => onSelectCreator(null)}
                aria-label="Remove creator filter"
              >
                <X size={8} />
              </button>
            )}

            <Popover
              open={creatorOpen}
              onClose={() => onCreatorOpenChange(false)}
              anchorRef={creatorTriggerRef}
              placement="bottom"
              align="start"
              matchAnchorWidth
              mobileSheet
              sheetTitle="CREATORS"
              guideAnchor="market.creator-menu"
              className="market-popover-menu"
              role="listbox"
              ariaLabel="Creators"
            >
              <CreatorList
                groups={creatorGroups}
                query={creatorQuery}
                onQueryChange={setCreatorQuery}
                autoFocus
                optionRole="option"
                onChoose={(slug) => {
                  onSelectCreator(slug);
                  onCreatorOpenChange(false);
                  setCreatorQuery('');
                }}
              />
            </Popover>
          </div>

          {/* Multi-Select Genre Popover */}
          <div className="market-select-wrap">
            <button
              ref={genreTriggerRef}
              type="button"
              className={`market-popover-trigger ${selectedGenres.length > 0 ? 'has-selection' : ''} ${genreOpen ? 'is-open' : ''}`}
              onClick={() => {
                onGenreOpenChange(!genreOpen);
                onCreatorOpenChange(false);
              }}
              aria-label="Filter by genre"
              aria-expanded={genreOpen}
            >
              <Music size={13} className="market-select-icon" />
              <span className="market-popover-trigger-label">
                {selectedGenres.length > 0
                  ? `GENRES (${selectedGenres.length})`
                  : `GENRES (${uniqueGenres.length})`}
              </span>
              <ChevronDown size={12} className="market-popover-chevron" />
            </button>
            {selectedGenres.length > 0 && (
              <button
                type="button"
                className="market-filter-clear-badge"
                onClick={onClearGenres}
                aria-label="Remove genre filter"
              >
                <X size={8} />
              </button>
            )}

            <Popover
              open={genreOpen}
              onClose={() => onGenreOpenChange(false)}
              anchorRef={genreTriggerRef}
              placement="bottom"
              align="start"
              matchAnchorWidth
              mobileSheet
              sheetTitle="GENRES"
              guideAnchor="market.genre-menu"
              className="market-popover-menu"
              role="listbox"
              ariaLabel="Genres"
            >
              <div className="market-popover-search">
                <Search size={11} className="market-search-icon" />
                <input
                  type="text"
                  placeholder="SEARCH GENRES..."
                  value={genreQuery}
                  onChange={(e) => setGenreQuery(e.target.value)}
                  className="market-popover-search-input"
                  autoFocus
                />
                {genreQuery && (
                  <button
                    type="button"
                    className="market-filter-clear-btn"
                    onClick={() => setGenreQuery('')}
                    aria-label="Clear genre search"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              <div className="market-popover-list">
                {selectedGenres.length > 0 && !genreQuery.trim() && (
                  <button
                    type="button"
                    className="market-popover-option market-popover-clear-row"
                    onClick={onClearGenres}
                  >
                    <span className="market-popover-option-text">
                      CLEAR ({selectedGenres.length})
                    </span>
                    <X size={11} />
                  </button>
                )}

                {genrePager.items.length === 0 ? (
                  <div className="market-popover-empty">NONE</div>
                ) : (
                  genrePager.items.map((g) => {
                    const isSelected = selectedGenres.some(
                      (s) => s.toLowerCase() === g.toLowerCase(),
                    );
                    return (
                      <button
                        key={g}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={`market-popover-option ${isSelected ? 'selected' : ''}`}
                        onClick={() => onToggleGenre(g)}
                      >
                        <span className="market-popover-option-text">{g.toUpperCase()}</span>
                        {isSelected && <Check size={11} className="market-popover-check" />}
                      </button>
                    );
                  })
                )}
              </div>

              <Pager
                page={genrePager.page}
                totalPages={genrePager.totalPages}
                onPageChange={genrePager.setPage}
                label="genres"
              />
            </Popover>
          </div>

          {/* Single Order Toggle Icon */}
          <div className="market-order-toggle">
            <Tooltip title={order === 'latest' ? 'Order: Latest' : 'Order: Oldest'}>
              <button
                type="button"
                className={`market-order-btn ${order === 'oldest' ? 'active' : ''}`}
                onClick={() => onOrderChange(order === 'latest' ? 'oldest' : 'latest')}
                aria-label={order === 'latest' ? 'Sort by Oldest' : 'Sort by Latest'}
              >
                {order === 'latest' ? (
                  <ArrowDownWideNarrow size={13} />
                ) : (
                  <ArrowUpNarrowWide size={13} />
                )}
              </button>
            </Tooltip>
          </div>

          {hasActiveFilters && (
            <Tooltip title="Reset">
              <button
                type="button"
                className="market-reset-filters-btn market-clear-all-btn"
                onClick={onClearAll}
                aria-label="Reset filters"
              >
                <RotateCcw size={12} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Active Filter Pills Bar */}
      {hasFilterPills && (
        <div className="market-active-pills" role="region" aria-label="Active filters">
          {likedOnly && (
            <button
              type="button"
              className="market-filter-pill creator"
              onClick={onToggleLiked}
            >
              <Heart size={10} fill="currentColor" />
              <span>LIKED</span>
              <X size={10} className="market-filter-pill-close" />
            </button>
          )}

          {followingOnly && (
            <button
              type="button"
              className="market-filter-pill creator"
              onClick={onToggleFollowing}
            >
              <UserCheck size={10} />
              <span>FOLLOWING</span>
              <X size={10} className="market-filter-pill-close" />
            </button>
          )}

          {selectedAlbum && (
            <button
              type="button"
              className="market-filter-pill genre"
              onClick={onClearAlbum}
            >
              <Disc3 size={10} />
              <span>{selectedAlbum.title}</span>
              <X size={10} className="market-filter-pill-close" />
            </button>
          )}

          {selectedGenres.map((genre) => (
            <button
              key={genre}
              type="button"
              className="market-filter-pill genre"
              onClick={() => onToggleGenre(genre)}
              aria-label={`Remove genre filter ${genre}`}
            >
              <Music size={10} />
              <span>{genre.toUpperCase()}</span>
              <X size={10} className="market-filter-pill-close" />
            </button>
          ))}

          {search.trim() && (
            <button
              type="button"
              className="market-filter-pill search"
              onClick={() => onSearchChange('')}
              aria-label="Clear search query"
            >
              <Search size={10} />
              <span>&ldquo;{search.trim()}&rdquo;</span>
              <X size={10} className="market-filter-pill-close" />
            </button>
          )}

          <button
            type="button"
            className="market-filter-pill-clear-all"
            onClick={onClearAll}
          >
            ALL
          </button>
        </div>
      )}
    </>
  );
};
