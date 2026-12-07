import { useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Disc3,
  ExternalLink,
  Headphones,
  Layers,
  Maximize2,
  Minimize2,
  Radio,
} from 'lucide-react';
import { Badges as GenreBadges } from '@/components/songs/tags';
import { BlockDropdown } from '@/components/ui/dropdown';
import { Pager } from '@/components/ui/pager';
import { Tooltip } from '@/components/ui/tooltip';
import { useCapacity, usePager } from '@/hooks/use-pager';
import { getNetworkLogo } from '@/lib/chain/registry';
import { ago as timeAgo, ms as formatMs, tx as shortTx, usd as formatUsd } from '@/lib/format';
import {
  FEED_VIEW_OPTIONS,
  type EnrichedEventItem,
  type FeedView,
  type PlaysFilter,
  type SettlementsFilter,
} from './types';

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
  const pageSize = useCapacity(listViewportRef, {
    itemHeight: estimatedRowHeight,
    gap: 6,
    min: 1,
    orientation: 'vertical',
  });
  const pager = usePager(feedRows, pageSize, `${feedView}:${playsFilter}:${settlementsFilter}`);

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
      className="earn-block"
      data-block="feed"
      data-focused={focused ? 'true' : 'false'}
    >
      <header className="earn-block__header">
        <BlockDropdown
          value={feedView}
          options={feedViewOptions}
          onChange={setFeedView}
          ariaLabel="Activity feed view"
        />

        <div className="earn-block__header-side">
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
                className="earn-block-expand-btn"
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

      <div className="earn-block__body earn-block__body--paginated">
        <div className="earn-feed-summary">
          {feedView === 'plays' ? (
            <>
              <span className="earn-feed-summary__item">
                <span className="earn-feed-summary__dot" data-tone="emerald" />
                {streamEventsCount} STREAMED
              </span>
              {licenseEventsCount > 0 && (
                <span className="earn-feed-summary__item">
                  <span className="earn-feed-summary__dot" data-tone="violet" />
                  {licenseEventsCount} LICENSED
                </span>
              )}
            </>
          ) : (
            <>
              <span className="earn-feed-summary__item">
                <span className="earn-feed-summary__dot" data-tone="emerald" />
                {settlementEvents.length} SETTLED
              </span>
              <span
                className="earn-feed-summary__item"
                style={{ marginLeft: 'auto', color: 'var(--primary)' }}
              >
                {formatUsd(totalSettledUsd)}
              </span>
            </>
          )}
        </div>

        <div ref={listViewportRef} className="earn-feed-list earn-feed-list--paginated">
          {feedRows.length === 0 ? (
            <div className="earn-block__empty">
              {feedView === 'plays' ? 'NO ACTIVITY IN WINDOW' : 'NO SETTLEMENTS IN WINDOW'}
            </div>
          ) : (
            pager.items.map((ev) => {
              const logo = getNetworkLogo(ev.network || ev.networkFamily);
              const genreListLabel = ev.genreLabel || ev.genre || 'Audio';

              if (feedView === 'plays') {
                return (
                  <div key={ev.id} className="earn-receipt-item">
                    <div className="earn-receipt-item__top">
                      <Tooltip
                        title={ev.songTitle}
                        description={`Genres: ${genreListLabel} · ${ev.networkLabel}`}
                        position="top"
                        style={{ display: 'inline-flex', minWidth: 0, maxWidth: '100%' }}
                      >
                        <span className="earn-receipt-item__song">
                          <span
                            className="earn-feed-summary__dot"
                            data-tone={ev.kind === 'license' ? 'violet' : 'emerald'}
                          />
                          {ev.songTitle}
                        </span>
                      </Tooltip>
                      <span
                        className="earn-receipt-item__amount"
                        data-tone={ev.kind === 'license' ? 'primary' : 'neutral'}
                      >
                        {ev.kind === 'license'
                          ? formatUsd(ev.royaltiesUsd)
                          : formatMs(ev.streamedMs)}
                      </span>
                    </div>
                    <div className="earn-receipt-item__bottom">
                      <span className="earn-receipt-item__meta">
                        <GenreBadges
                          genres={ev.allGenres?.length ? ev.allGenres : [ev.genre || 'Audio']}
                          isMobile={isMobile}
                        />
                        <span>{ev.ratioPct.toFixed(1)}%</span>
                        {logo && <img src={logo} alt="" className="earn-network-filter__logo" />}
                        <span>{ev.networkLabel.split(' ')[0]}</span>
                      </span>
                      <span className="earn-receipt-item__meta">{timeAgo(ev.timestamp)}</span>
                    </div>
                    {focused && (
                      <div className="earn-receipt-detail">
                        <div className="earn-receipt-detail__row">
                          <span>Streamed / Duration</span>
                          <strong>
                            {formatMs(ev.streamedMs)} / {formatMs(ev.durationMs)} (
                            {ev.ratioPct.toFixed(1)}%)
                          </strong>
                        </div>
                        <div className="earn-receipt-detail__row">
                          <span>Royalties</span>
                          <strong>{formatUsd(ev.royaltiesUsd)}</strong>
                        </div>
                      </div>
                    )}
                  </div>
                );
              }

              return (
                <div key={ev.id} className="earn-receipt-item">
                  <div className="earn-receipt-item__top">
                    <Tooltip
                      title={ev.songTitle}
                      description={`${ev.kind === 'license' ? 'License' : 'Stream'} settlement · Genres: ${genreListLabel} · ${ev.networkLabel}`}
                      position="top"
                      style={{ display: 'inline-flex', minWidth: 0, maxWidth: '100%' }}
                    >
                      <span className="earn-receipt-item__song">
                        <span className="earn-settlement-badge" data-tone="emerald">
                          <CheckCircle2 size={10} />
                          Settled
                        </span>
                        <span>
                          {ev.kind === 'license' ? 'License' : 'Stream'} · {ev.songTitle}
                        </span>
                      </span>
                    </Tooltip>
                    <span className="earn-receipt-item__amount" data-tone="primary">
                      {formatUsd(ev.royaltiesUsd)}
                    </span>
                  </div>
                  <div className="earn-receipt-item__bottom">
                    <span className="earn-receipt-item__meta">
                      {logo && <img src={logo} alt="" className="earn-network-filter__logo" />}
                      <span>{ev.networkLabel}</span>
                      {ev.txHash && ev.explorerUrl ? (
                        <a
                          href={ev.explorerUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="earn-receipt-tx"
                        >
                          <span>{shortTx(ev.txHash)}</span>
                          <ExternalLink size={10} />
                        </a>
                      ) : ev.txHash ? (
                        <span>{shortTx(ev.txHash)}</span>
                      ) : null}
                    </span>
                    <span className="earn-receipt-item__meta">{timeAgo(ev.timestamp)}</span>
                  </div>
                  {focused && (
                    <div className="earn-receipt-detail">
                      <div className="earn-receipt-detail__row">
                        <span>Royalties (80%)</span>
                        <strong>{formatUsd(ev.royaltiesUsd)}</strong>
                      </div>
                      <div className="earn-receipt-detail__row">
                        <span>Platform fee (20%)</span>
                        <strong>{formatUsd(ev.platformFeeUsd)}</strong>
                      </div>
                      <div className="earn-receipt-detail__row">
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

        <Pager
          page={pager.page}
          totalPages={pager.totalPages}
          onPageChange={pager.setPage}
          label="activity"
          className="earn-feed-pager"
        />
      </div>
    </section>
  );
}
