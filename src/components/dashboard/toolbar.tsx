import React, { useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpDown,
  Clock,
  Disc3,
  DollarSign,
  Globe,
  Headphones,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import { useChain } from '@/contexts/network';
import { activeNetworkFilters, type NetworkFilter } from '@/lib/earnings';
import { ms as formatMs, usd as formatUsd } from '@/lib/format';
import type { CreatorEarningsSummary } from '@/lib/schema';
import { BlockDropdown, type DropdownOption } from '@/components/ui/dropdown';
import { Tooltip } from '@/components/ui/tooltip';
import {
  DATE_WINDOW_OPTIONS,
  LIST_SORT_OPTIONS,
  SOURCE_OPTIONS,
  type DateWindow,
  type ListSortKey,
  type RevenueSourceFilter,
  type StatId,
} from './types';

export interface ToolbarProps {
  viewMode: 'list' | 'charts';
  summary: CreatorEarningsSummary;
  networkFilter: NetworkFilter;
  onNetworkFilterChange: (next: NetworkFilter) => void;
  selectedStat: StatId;
  onSelectStat: (statId: StatId) => void;
  sourceFilter: RevenueSourceFilter;
  onSourceFilterChange: (next: RevenueSourceFilter) => void;
  dateWindow: DateWindow;
  onDateWindowChange: (next: DateWindow) => void;
  sortBy: ListSortKey;
  onSortByChange: (next: ListSortKey) => void;
  search: string;
  onSearchChange: (next: string) => void;
  isRefreshing: boolean;
  onRefresh: () => void;
}

interface KpiItem {
  id: StatId;
  label: string;
  value: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  tooltip: string;
}

export const Toolbar: React.FC<ToolbarProps> = ({
  viewMode,
  summary,
  networkFilter,
  onNetworkFilterChange,
  selectedStat,
  onSelectStat,
  sourceFilter,
  onSourceFilterChange,
  dateWindow,
  onDateWindowChange,
  sortBy,
  onSortByChange,
  search,
  onSearchChange,
  isRefreshing,
  onRefresh,
}) => {
  const { chains: activeChains } = useChain();
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const networkOptions = useMemo<DropdownOption<NetworkFilter>[]>(
    () => [
      { value: 'all', label: 'ALL', icon: Globe, tooltip: 'All active networks' },
      ...activeNetworkFilters(activeChains).map((item) => ({
        value: item.family,
        label: item.label.toUpperCase(),
        logoUrl: item.logoUrl,
        tooltip: `${item.label} network`,
      })),
    ],
    [activeChains],
  );

  const kpiItems = useMemo<KpiItem[]>(
    () => [
      {
        id: 'profit',
        label: 'PROFIT',
        value: formatUsd(summary.totalProfitUsd),
        icon: DollarSign,
        tooltip: `Creator Profit (80%): Licenses ${formatUsd(summary.licenseProfitUsd)} • Streams ${formatUsd(summary.streamProfitUsd)}`,
      },
      {
        id: 'plays',
        label: 'PLAYS',
        value: summary.totalPlays.toLocaleString(),
        icon: Headphones,
        tooltip: `${summary.totalPlays.toLocaleString()} public streams across ${summary.publishedCount} releases`,
      },
      {
        id: 'streamed',
        label: 'STREAMED',
        value: formatMs(summary.totalStreamedMs),
        icon: Clock,
        tooltip: 'Total recorded listening duration across published releases',
      },
      {
        id: 'ratio',
        label: 'AVG RATIO',
        value: `${summary.avgRatioPct.toFixed(1)}%`,
        icon: Activity,
        tooltip: 'Average % of track duration streamed per play',
      },
      {
        id: 'licenses',
        label: 'LICENSES',
        value: `${summary.licensesSold} / ${summary.licensesMinted}`,
        icon: Disc3,
        tooltip: `${summary.licensesSold} sold • ${summary.licensesRemaining} remaining of ${summary.licensesMinted} minted`,
      },
    ],
    [summary],
  );

  const secondaryKpiOptions = useMemo<DropdownOption<StatId>[]>(
    () =>
      kpiItems
        .filter((k) => k.id === 'ratio' || k.id === 'licenses')
        .map((k) => ({
          value: k.id,
          label: `${k.label} ${k.value}`,
          icon: k.icon,
          tooltip: k.tooltip,
        })),
    [kpiItems],
  );

  const allKpiOptions = useMemo<DropdownOption<StatId>[]>(
    () =>
      kpiItems.map((k) => ({
        value: k.id,
        label: `${k.label} ${k.value}`,
        icon: k.icon,
        tooltip: k.tooltip,
      })),
    [kpiItems],
  );

  const activeSecondaryStat: StatId =
    selectedStat === 'ratio' || selectedStat === 'licenses' ? selectedStat : 'ratio';

  return (
    <div
      className={`earn-toolbar ${mobileSearchOpen || Boolean(search) ? 'search-open' : ''}`}
      data-guide="dashboard.toolbar"
    >
      {/* Network Filter */}
      <div className="market-view-select-wrap">
        <BlockDropdown
          variant="header"
          value={networkFilter}
          options={networkOptions}
          onChange={onNetworkFilterChange}
          ariaLabel="Filter revenue by network"
          align="start"
        />
      </div>

      {/* Desktop KPI Strip */}
      <div
        className="earn-kpi-inline-strip"
        role="group"
        aria-label="Creator earnings and streaming metrics"
      >
        {kpiItems.map((item) => {
          const ItemIcon = item.icon;
          const isPrimaryTier =
            item.id === 'profit' || item.id === 'plays' || item.id === 'streamed';
          const isActive = selectedStat === item.id;
          return (
            <Tooltip key={item.id} title={item.label} description={item.tooltip}>
              <button
                type="button"
                className={`earn-kpi-inline-pill ${isPrimaryTier ? 'tier-primary' : 'tier-secondary'} ${isActive ? 'active' : ''}`}
                onClick={() => onSelectStat(item.id)}
                aria-pressed={isActive}
              >
                <ItemIcon size={11} className="earn-kpi-icon" />
                <span className="earn-kpi-label">{item.label}</span>
                <span className="earn-kpi-value">{item.value}</span>
              </button>
            </Tooltip>
          );
        })}
      </div>

      {/* Intermediate Overflow Dropdown (861px–1120px) */}
      <div className="market-view-select-wrap earn-kpi-overflow-wrap">
        <BlockDropdown
          variant="header"
          value={activeSecondaryStat}
          options={secondaryKpiOptions}
          onChange={onSelectStat}
          ariaLabel="More earnings stats"
          align="start"
        />
      </div>

      {/* Mobile & Tablet KPI Selector (<= 860px — shows ALL 5 metrics in sheet!) */}
      <div className="market-view-select-wrap earn-kpi-select-wrap">
        <BlockDropdown
          variant="header"
          value={selectedStat}
          options={allKpiOptions}
          onChange={onSelectStat}
          ariaLabel="Metrics"
          align="start"
        />
      </div>

      {/* CHARTS Mode Filters */}
      {viewMode === 'charts' && (
        <>
          <div className="market-view-select-wrap">
            <BlockDropdown
              variant="header"
              value={sourceFilter}
              options={SOURCE_OPTIONS}
              onChange={onSourceFilterChange}
              ariaLabel="Filter revenue source"
              align="start"
            />
          </div>

          <div className="market-view-select-wrap">
            <BlockDropdown
              variant="header"
              value={dateWindow}
              options={DATE_WINDOW_OPTIONS}
              onChange={onDateWindowChange}
              ariaLabel="Select chart time window"
              align="start"
            />
          </div>
        </>
      )}

      <div className="earn-toolbar-right">
        {viewMode === 'list' && (
          <>
            <div
              className={`profile-header-search ${mobileSearchOpen || Boolean(search) ? 'expanded' : ''}`}
            >
              <Tooltip title="Search Releases">
                <button
                  type="button"
                  className="profile-header-search-toggle"
                  onClick={() => {
                    setMobileSearchOpen((prev) => {
                      const next = !prev;
                      if (next) setTimeout(() => searchInputRef.current?.focus(), 0);
                      return next;
                    });
                  }}
                  aria-label="Search published tracks"
                >
                  <Search size={12} />
                </button>
              </Tooltip>
              <input
                ref={searchInputRef}
                type="text"
                className="profile-header-search-input"
                placeholder="Search releases..."
                value={search}
                onChange={(e) => onSearchChange(e.target.value)}
              />
              {(search || mobileSearchOpen) && (
                <button
                  type="button"
                  className="profile-header-search-clear"
                  onClick={() => {
                    onSearchChange('');
                    setMobileSearchOpen(false);
                  }}
                  aria-label="Clear search"
                >
                  <X size={11} />
                </button>
              )}
            </div>

            <div className="market-view-select-wrap">
              <BlockDropdown
                variant="header"
                value={sortBy}
                options={LIST_SORT_OPTIONS}
                onChange={onSortByChange}
                ariaLabel="Sort published releases"
                align="end"
                triggerIcon={ArrowUpDown}
              />
            </div>
          </>
        )}

        <Tooltip title="Sync Revenue">
          <button
            type="button"
            className="profile-header-icon-btn"
            onClick={onRefresh}
            aria-label="Sync revenue"
          >
            <RotateCcw size={12} className={isRefreshing ? 'spin-icon' : ''} />
          </button>
        </Tooltip>
      </div>
    </div>
  );
};
