import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Disc3,
  ExternalLink,
  Headphones,
  Layers,
  Maximize2,
  Minimize2,
  Radio,
} from 'lucide-react';
import { Tooltip } from '../daw/tooltip';
import { formatUsd, getNetworkLogo } from '../../hooks/use-earnings';
import { BlockDropdown } from './dropdown';
import { GenreBadges } from './genres';
import {
  FEED_VIEW_OPTIONS,
  formatMs,
  shortTx,
  timeAgo,
  type EnrichedEventItem,
  type FeedView,
  type PlaysFilter,
  type SettlementsFilter,
} from './utils';

export interface ActivityFeedProps {
  events: EnrichedEventItem[];
  focused: boolean;
  isMobile: boolean;
  onToggleFocus: () => void;
}

export function ActivityFeed({
  events,
  focused,
  isMobile,
  onToggleFocus,
}: ActivityFeedProps) {
  const [feedView, setFeedView] = useState<FeedView>('plays');
  const [playsFilter, setPlaysFilter] = useState<PlaysFilter>('all');
  const [settlementsFilter, setSettlementsFilter] = useState<SettlementsFilter>('all');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(4);
  const listViewportRef = useRef<HTMLDivElement | null>(null);

  const filteredPlayEvents = useMemo(() => {
    if (playsFilter === 'all') return events;
    return events.filter((e) => e.kind === playsFilter);
  }, [events, playsFilter]);

  const allSettlementEvents = useMemo(
    () => events.filter((e) => Boolean(e.txHash) || e.royaltiesUsd > 0 || e.totalUsd > 0),
    [events],
  );

  const settledOnlyEvents = useMemo(
    () => allSettlementEvents.filter((e) => Boolean(e.txHash)),
    [allSettlementEvents],
  );

  const settlementEvents = useMemo(
    () => (settlementsFilter === 'settled' ? settledOnlyEvents : allSettlementEvents),
    [settlementsFilter, settledOnlyEvents, allSettlementEvents],
  );

  const feedRows = feedView === 'plays' ? filteredPlayEvents : settlementEvents;

  const streamEventsCount = useMemo(
    () => events.filter((e) => e.kind === 'stream').length,
    [events],
  );
  const licenseEventsCount = useMemo(
    () => events.filter((e) => e.kind === 'license').length,
    [events],
  );
  const totalSettledUsd = useMemo(
    () => settlementEvents.reduce((acc, e) => acc + e.royaltiesUsd, 0),
    [settlementEvents],
  );

  const estimatedRowHeight = focused ? (isMobile ? 114 : 112) : isMobile ? 64 : 62;

  useEffect(() => {
    const el = listViewportRef.current;
    if (!el) return;
    const recalc = () => {
      const h = el.clientHeight;
      if (h <= 0) return;
      const next = Math.max(1, Math.floor((h + 6) / (estimatedRowHeight + 6)));
      setPageSize((prev) => (prev === next ? prev : next));
    };
    recalc();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(recalc);
    ro.observe(el);
    return () => ro.disconnect();
  }, [estimatedRowHeight, feedRows.length]);

  const totalPages = Math.max(1, Math.ceil(feedRows.length / pageSize));
  const clampedPage = Math.min(page, totalPages - 1);

  useEffect(() => {
    setPage(0);
  }, [feedView, playsFilter, settlementsFilter]);

  useEffect(() => {
    if (page !== clampedPage) setPage(clampedPage);
  }, [page, clampedPage]);

  const visibleRows = useMemo(
    () => feedRows.slice(clampedPage * pageSize, (clampedPage + 1) * pageSize),
    [feedRows, clampedPage, pageSize],
  );

  const feedViewOptions = useMemo(
    () =>
      isMobile
        ? [
          {
            value: 'plays' as const,
            label: `ACTIVITY (${events.length})`,
            icon: Radio,
            tooltip: 'Chronological stream and license activity feed',
          },
          {
            value: 'settlements' as const,
            label: `SETTLEMENTS (${allSettlementEvents.length})`,
            icon: Layers,
            tooltip: 'Verified royalty settlements and receipts',
          },
        ]
        : FEED_VIEW_OPTIONS,
    [isMobile, events.length, allSettlementEvents.length],
  );

  return (
    <section
      className="cm-block"
      data-block="feed"
      data-focused={focused ? 'true' : 'false'}
    >
      <header className="cm-block__header">
        <BlockDropdown
          value={feedView}
          options={feedViewOptions}
          onChange={setFeedView}
          ariaLabel="Activity feed view"
        />

        <div className="cm-block__header-side">
          {feedView === 'plays' ? (
            <BlockDropdown
              value={playsFilter}
              options={[
                {
                  value: 'all',
                  label: 'ALL',
                  count: events.length,
                  icon: Layers,
                  tooltip: 'All stream and license events',
                },
                {
                  value: 'stream',
                  label: 'STREAMED',
                  count: streamEventsCount,
                  icon: Headphones,
                  tooltip: 'Filter to recorded stream plays',
                },
                {
                  value: 'license',
                  label: 'LICENSED',
                  count: licenseEventsCount,
                  icon: Disc3,
                  tooltip: 'Filter to license purchases',
                },
              ]}
              onChange={setPlaysFilter}
              ariaLabel="Filter plays"
              align="end"
            />
          ) : (
            <BlockDropdown
              value={settlementsFilter}
              options={[
                {
                  value: 'all',
                  label: 'ALL',
                  count: allSettlementEvents.length,
                  icon: Layers,
                  tooltip: 'All royalty settlements',
                },
                {
                  value: 'settled',
                  label: 'VERIFIED TX',
                  count: settledOnlyEvents.length,
                  icon: CheckCircle2,
                  tooltip: 'Settlements with a recorded transaction receipt',
                },
              ]}
              onChange={setSettlementsFilter}
              ariaLabel="Filter settlements"
              align="end"
            />
          )}
          {!isMobile && (
            <Tooltip title={focused ? 'Restore layout' : 'Expand activity'}>
              <button
                type="button"
                className="cm-block-expand-btn"
                onClick={onToggleFocus}
                aria-label={focused ? 'Restore activity panel size' : 'Expand activity panel'}
                aria-pressed={focused}
              >
                {focused ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              </button>
            </Tooltip>
          )}
        </div>
      </header>

      <div className="cm-block__body cm-block__body--paginated">
        <div className="cm-feed-summary">
          {feedView === 'plays' ? (
            <>
              <span className="cm-feed-summary__item">
                <span className="cm-feed-summary__dot" data-tone="emerald" />
                {streamEventsCount} STREAMED
              </span>
              {licenseEventsCount > 0 && (
                <span className="cm-feed-summary__item">
                  <span className="cm-feed-summary__dot" data-tone="violet" />
                  {licenseEventsCount} LICENSED
                </span>
              )}
            </>
          ) : (
            <>
              <span className="cm-feed-summary__item">
                <span className="cm-feed-summary__dot" data-tone="emerald" />
                {settlementEvents.length} SETTLED
              </span>
              <span
                className="cm-feed-summary__item"
                style={{ marginLeft: 'auto', color: 'var(--primary)' }}
              >
                {formatUsd(totalSettledUsd)}
              </span>
            </>
          )}
        </div>

        <div ref={listViewportRef} className="cm-feed-list cm-feed-list--paginated">
          {feedRows.length === 0 ? (
            <div className="cm-block__empty">
              {feedView === 'plays' ? 'NO ACTIVITY IN WINDOW' : 'NO SETTLEMENTS IN WINDOW'}
            </div>
          ) : (
            visibleRows.map((ev) => {
              const logo = getNetworkLogo(ev.network || ev.networkFamily);
              const genreListLabel = ev.genreLabel || ev.genre || 'Audio';

              if (feedView === 'plays') {
                return (
                  <div key={ev.id} className="cm-receipt-item">
                    <div className="cm-receipt-item__top">
                      <Tooltip
                        title={ev.songTitle}
                        description={`Genres: ${genreListLabel} · ${ev.networkLabel}`}
                        position="top"
                        style={{ display: 'inline-flex', minWidth: 0, maxWidth: '100%' }}
                      >
                        <span className="cm-receipt-item__song">
                          <span
                            className="cm-feed-summary__dot"
                            data-tone={ev.kind === 'license' ? 'violet' : 'emerald'}
                          />
                          {ev.songTitle}
                        </span>
                      </Tooltip>
                      <span
                        className="cm-receipt-item__amount"
                        data-tone={ev.kind === 'license' ? 'primary' : 'neutral'}
                      >
                        {ev.kind === 'license'
                          ? formatUsd(ev.royaltiesUsd)
                          : formatMs(ev.streamedMs)}
                      </span>
                    </div>
                    <div className="cm-receipt-item__bottom">
                      <span className="cm-receipt-item__meta">
                        <GenreBadges
                          genres={ev.allGenres?.length ? ev.allGenres : [ev.genre || 'Audio']}
                          isMobile={isMobile}
                        />
                        <span>{ev.ratioPct.toFixed(1)}%</span>
                        {logo && <img src={logo} alt="" className="cm-network-filter__logo" />}
                        <span>{ev.networkLabel.split(' ')[0]}</span>
                      </span>
                      <span className="cm-receipt-item__meta">{timeAgo(ev.timestamp)}</span>
                    </div>
                    {focused && (
                      <div className="cm-receipt-detail">
                        <div className="cm-receipt-detail__row">
                          <span>Streamed / Duration</span>
                          <strong>
                            {formatMs(ev.streamedMs)} / {formatMs(ev.durationMs)} (
                            {ev.ratioPct.toFixed(1)}%)
                          </strong>
                        </div>
                        <div className="cm-receipt-detail__row">
                          <span>Royalties</span>
                          <strong>{formatUsd(ev.royaltiesUsd)}</strong>
                        </div>
                      </div>
                    )}
                  </div>
                );
              }

              return (
                <div key={ev.id} className="cm-receipt-item">
                  <div className="cm-receipt-item__top">
                    <Tooltip
                      title={ev.songTitle}
                      description={`${ev.kind === 'license' ? 'License' : 'Stream'} settlement · Genres: ${genreListLabel} · ${ev.networkLabel}`}
                      position="top"
                      style={{ display: 'inline-flex', minWidth: 0, maxWidth: '100%' }}
                    >
                      <span className="cm-receipt-item__song">
                        <span className="cm-settlement-badge" data-tone="emerald">
                          <CheckCircle2 size={10} />
                          Settled
                        </span>
                        <span>
                          {ev.kind === 'license' ? 'License' : 'Stream'} · {ev.songTitle}
                        </span>
                      </span>
                    </Tooltip>
                    <span className="cm-receipt-item__amount" data-tone="primary">
                      {formatUsd(ev.royaltiesUsd)}
                    </span>
                  </div>
                  <div className="cm-receipt-item__bottom">
                    <span className="cm-receipt-item__meta">
                      {logo && <img src={logo} alt="" className="cm-network-filter__logo" />}
                      <span>{ev.networkLabel}</span>
                      {ev.txHash && ev.explorerUrl ? (
                        <a
                          href={ev.explorerUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="cm-receipt-tx"
                        >
                          <span>{shortTx(ev.txHash)}</span>
                          <ExternalLink size={10} />
                        </a>
                      ) : ev.txHash ? (
                        <span>{shortTx(ev.txHash)}</span>
                      ) : null}
                    </span>
                    <span className="cm-receipt-item__meta">{timeAgo(ev.timestamp)}</span>
                  </div>
                  {focused && (
                    <div className="cm-receipt-detail">
                      <div className="cm-receipt-detail__row">
                        <span>Royalties (80%)</span>
                        <strong>{formatUsd(ev.royaltiesUsd)}</strong>
                      </div>
                      <div className="cm-receipt-detail__row">
                        <span>Platform fee (20%)</span>
                        <strong>{formatUsd(ev.platformFeeUsd)}</strong>
                      </div>
                      <div className="cm-receipt-detail__row">
                        <span>Streamed</span>
                        <strong>{formatMs(ev.streamedMs)}</strong>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {totalPages > 1 && (
          <div className="cm-feed-pager">
            <button
              type="button"
              className="market-stepper-btn"
              disabled={clampedPage <= 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              aria-label="Previous activity page"
            >
              <ChevronLeft size={12} />
            </button>
            <span className="market-stepper-label">
              {clampedPage + 1}/{totalPages}
            </span>
            <button
              type="button"
              className="market-stepper-btn"
              disabled={clampedPage >= totalPages - 1}
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              aria-label="Next activity page"
            >
              <ChevronRight size={12} />
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
