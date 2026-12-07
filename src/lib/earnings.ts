import type { FacilitatorChain } from '@compose-market/sdk/chains';
import {
  classifyNetwork,
  getNetworkLogo,
  networkLogo,
} from './chain/registry';
import type {
  CreatorEarningsResponse,
  CreatorEarningsSummary,
  EarningEventItem,
  NetworkEarningsBreakdown,
  Song,
  SongEarningsItem,
} from './schema';

export type NetworkFilter = 'all' | 'base' | 'tempo' | 'solana';

export interface LicenseMetrics {
  sold?: number;
  remaining?: number;
  minted?: number;
  priceUsd?: number;
}

export function licenseSales(allocation: number, remaining: bigint): number {
  if (
    !Number.isSafeInteger(allocation) ||
    allocation < 0 ||
    remaining < 0n ||
    remaining > BigInt(allocation)
  ) {
    throw new Error('The license allocation does not match the minted song');
  }
  return allocation - Number(remaining);
}

export function activeNetworkFilters(
  chains: readonly FacilitatorChain[],
): Array<{ family: Exclude<NetworkFilter, 'all'>; label: string; logoUrl: string | null }> {
  const seen = new Set<Exclude<NetworkFilter, 'all'>>();
  const options: Array<{
    family: Exclude<NetworkFilter, 'all'>;
    label: string;
    logoUrl: string | null;
  }> = [];
  for (const chain of chains) {
    const { family } = classifyNetwork(chain.network, chain);
    if (family === 'other' || seen.has(family)) continue;
    seen.add(family);
    const label = family === 'base' ? 'Base' : family === 'solana' ? 'Solana' : 'Tempo';
    options.push({
      family,
      label,
      logoUrl: networkLogo(chain.network) ?? getNetworkLogo(family),
    });
  }
  return options;
}

export function buildEmptySongEarning(song: Song): SongEarningsItem {
  const { family, label } = classifyNetwork(song.network);
  const minted = Math.max(0, Number(song.licenses || 0));
  const durationSec = Math.max(0, Number(song.duration || 0));
  const durationMs = Math.round(durationSec * 1000);
  const plays = Math.max(0, Number(song.plays || 0));
  const rawSongGenres = [
    ...(Array.isArray(song.genres) ? song.genres : []),
    ...(Array.isArray(song.tags) ? song.tags : []),
  ]
    .flatMap((g) => (typeof g === 'string' ? g.split(',') : []))
    .map((g) => g.trim())
    .filter(Boolean);
  const seenGenres = new Set<string>();
  const dedupedGenres: string[] = [];
  for (const g of rawSongGenres) {
    const k = g.toLowerCase();
    if (!seenGenres.has(k)) {
      seenGenres.add(k);
      dedupedGenres.push(g);
    }
  }
  const genres = dedupedGenres.length > 0 ? dedupedGenres : ['Audio'];
  const primaryGenre = genres[0] || 'Audio';
  const parsedLastPlayed = song.last_played_at ? Date.parse(song.last_played_at) : 0;
  const lastPlayedAt =
    Number.isFinite(parsedLastPlayed) && parsedLastPlayed > 0 ? parsedLastPlayed : 0;
  const licensePriceUsd = Math.max(0, Number(song.license_price || 0));
  const streamPriceUsd = Math.max(0, Number(song.stream_price || 0));

  return {
    songId: song.id,
    title: song.title || 'Untitled',
    image: song.image || null,
    genres,
    primaryGenre,
    durationSec,
    durationMs,
    chainSongId: song.chain_song_id || null,
    network: song.network || null,
    networkFamily: family,
    networkLabel: label,
    explorerUrl: song.tx_url || null,
    txHash: song.tx_hash || null,
    licensesMinted: minted,
    licensesRemaining: minted,
    licensesSold: 0,
    licensePriceUsd,
    streamPriceUsd,
    licenseProfitUsd: 0,
    streamProfitUsd: 0,
    totalProfitUsd: 0,
    platformFeeUsd: 0,
    grossUsd: 0,
    plays,
    streamSettlements: 0,
    streamedMs: 0,
    avgStreamedMs: 0,
    ratioPct: 0,
    lastPlayedAt,
  };
}

export function aggregateNetworks(items: readonly SongEarningsItem[]): NetworkEarningsBreakdown[] {
  const buckets = new Map<string, NetworkEarningsBreakdown>();
  for (const base of items) {
    const key = base.networkFamily !== 'other' ? base.networkFamily : base.network || 'other';
    const existing: NetworkEarningsBreakdown = buckets.get(key) || {
      network: key,
      family: base.networkFamily,
      label:
        base.networkFamily === 'base'
          ? 'Base'
          : base.networkFamily === 'tempo'
            ? 'Tempo'
            : base.networkFamily === 'solana'
              ? 'Solana'
              : base.networkLabel,
      songCount: 0,
      licensesSold: 0,
      licensesRemaining: 0,
      plays: 0,
      streamedMs: 0,
      licenseProfitUsd: 0,
      streamProfitUsd: 0,
      totalProfitUsd: 0,
      platformFeeUsd: 0,
      grossUsd: 0,
    };
    existing.songCount += 1;
    existing.licensesSold += base.licensesSold;
    existing.licensesRemaining += base.licensesRemaining;
    existing.plays += base.plays;
    existing.streamedMs += base.streamedMs;
    existing.licenseProfitUsd = Number((existing.licenseProfitUsd + base.licenseProfitUsd).toFixed(6));
    existing.streamProfitUsd = Number((existing.streamProfitUsd + base.streamProfitUsd).toFixed(6));
    existing.totalProfitUsd = Number((existing.totalProfitUsd + base.totalProfitUsd).toFixed(6));
    existing.platformFeeUsd = Number((existing.platformFeeUsd + base.platformFeeUsd).toFixed(6));
    existing.grossUsd = Number((existing.grossUsd + base.grossUsd).toFixed(6));
    buckets.set(key, existing);
  }
  return Array.from(buckets.values());
}

export function computeEarnings(
  publishedSongs: Song[],
  remoteData: CreatorEarningsResponse | null | undefined,
  networkFilter: string,
  liveLicenses?: Record<string, LicenseMetrics>,
): {
  summary: CreatorEarningsSummary;
  networks: NetworkEarningsBreakdown[];
  songMetrics: Record<string, SongEarningsItem>;
  allSongMetrics: Record<string, SongEarningsItem>;
  filteredSongs: Song[];
  events: EarningEventItem[];
} {
  const allSongMetrics: Record<string, SongEarningsItem> = {};

  for (const song of publishedSongs) {
    const remote = remoteData?.songs?.[song.id];
    const empty = buildEmptySongEarning(song);
    const base: SongEarningsItem = remote
      ? {
          ...empty,
          ...remote,
          durationSec: remote.durationSec || empty.durationSec,
          durationMs: remote.durationMs || empty.durationMs,
          genres: remote.genres?.length ? remote.genres : empty.genres,
          primaryGenre: remote.primaryGenre || empty.primaryGenre,
          lastPlayedAt: remote.lastPlayedAt > 0 ? remote.lastPlayedAt : empty.lastPlayedAt,
        }
      : empty;
    const live = liveLicenses?.[song.id];

    if (live) {
      if (live.priceUsd !== undefined && live.priceUsd > 0) {
        base.licensePriceUsd = live.priceUsd;
      }
      if (live.remaining !== undefined) {
        base.licensesRemaining = Math.max(0, live.remaining);
      }
      if (live.sold !== undefined) {
        base.licensesSold = Math.max(base.licensesSold, live.sold);
      }
      base.licensesMinted = Math.max(
        base.licensesMinted,
        live.minted ?? 0,
        Number(song.licenses || 0),
        base.licensesSold + base.licensesRemaining,
      );
      const computedLicProfit = Number((base.licensesSold * base.licensePriceUsd * 0.8).toFixed(6));
      base.licenseProfitUsd = Math.max(base.licenseProfitUsd, computedLicProfit);
      base.totalProfitUsd = Number((base.licenseProfitUsd + base.streamProfitUsd).toFixed(6));
      base.grossUsd = Number((base.totalProfitUsd / 0.8).toFixed(6));
      base.platformFeeUsd = Number((base.grossUsd - base.totalProfitUsd).toFixed(6));
    }

    base.plays = Math.max(base.plays, Number(song.plays || 0));
    base.streamedMs = Math.max(0, Math.round(Number(base.streamedMs || 0)));
    const streamDenom = base.streamSettlements > 0 ? base.streamSettlements : base.plays;
    base.avgStreamedMs =
      streamDenom > 0 && base.streamedMs > 0 ? Math.round(base.streamedMs / streamDenom) : 0;
    base.ratioPct =
      base.ratioPct > 0
        ? base.ratioPct
        : streamDenom > 0 && base.durationMs > 0 && base.streamedMs > 0
          ? Number(
              Math.min(100, (base.streamedMs / (streamDenom * base.durationMs)) * 100).toFixed(1),
            )
          : 0;

    if (!base.txHash && song.tx_hash) base.txHash = song.tx_hash;
    if (!base.explorerUrl && song.tx_url) base.explorerUrl = song.tx_url;
    allSongMetrics[song.id] = base;
  }

  const normalizedFilter = (networkFilter || 'all').trim().toLowerCase();
  const matchesFilter = (item: SongEarningsItem | undefined) => {
    if (!item) return false;
    if (normalizedFilter === 'all') return true;
    return (
      item.networkFamily === normalizedFilter ||
      (item.network || '').toLowerCase() === normalizedFilter
    );
  };

  const filteredSongs = publishedSongs.filter((song) => matchesFilter(allSongMetrics[song.id]));
  const activeItems = filteredSongs.map((s) => allSongMetrics[s.id]).filter(Boolean);

  const displaySongMetrics: Record<string, SongEarningsItem> = {};
  for (const [songId, item] of Object.entries(allSongMetrics)) {
    if (matchesFilter(item)) {
      displaySongMetrics[songId] = item;
    } else {
      displaySongMetrics[songId] = {
        ...item,
        licensesSold: 0,
        licenseProfitUsd: 0,
        streamProfitUsd: 0,
        totalProfitUsd: 0,
        platformFeeUsd: 0,
        grossUsd: 0,
        streamSettlements: 0,
        streamedMs: 0,
        avgStreamedMs: 0,
        ratioPct: 0,
      };
    }
  }

  const totalProfitUsd = Number(
    activeItems.reduce((acc, s) => acc + s.totalProfitUsd, 0).toFixed(6),
  );
  const licenseProfitUsd = Number(
    activeItems.reduce((acc, s) => acc + s.licenseProfitUsd, 0).toFixed(6),
  );
  const streamProfitUsd = Number(
    activeItems.reduce((acc, s) => acc + s.streamProfitUsd, 0).toFixed(6),
  );
  const platformFeeUsd = Number(
    activeItems.reduce((acc, s) => acc + s.platformFeeUsd, 0).toFixed(6),
  );
  const grossUsd = Number(activeItems.reduce((acc, s) => acc + s.grossUsd, 0).toFixed(6));
  const totalPlays = activeItems.reduce((acc, s) => acc + s.plays, 0);
  const totalStreamedMs = activeItems.reduce((acc, s) => acc + s.streamedMs, 0);
  const avgStreamedMs =
    totalPlays > 0 && totalStreamedMs > 0 ? Math.round(totalStreamedMs / totalPlays) : 0;
  const ratioItems = activeItems.filter((s) => s.ratioPct > 0);
  const avgRatioPct =
    ratioItems.length > 0
      ? Number((ratioItems.reduce((acc, s) => acc + s.ratioPct, 0) / ratioItems.length).toFixed(1))
      : 0;
  const peakRatioPct =
    ratioItems.length > 0 ? Number(Math.max(...ratioItems.map((s) => s.ratioPct)).toFixed(1)) : 0;

  const summary: CreatorEarningsSummary = {
    totalProfitUsd,
    licenseProfitUsd,
    streamProfitUsd,
    platformFeeUsd,
    grossUsd,
    licensesSold: activeItems.reduce((acc, s) => acc + s.licensesSold, 0),
    licensesRemaining: activeItems.reduce((acc, s) => acc + s.licensesRemaining, 0),
    licensesMinted: activeItems.reduce((acc, s) => acc + s.licensesMinted, 0),
    totalPlays,
    totalStreamedMs,
    avgStreamedMs,
    avgRatioPct,
    peakRatioPct,
    publishedCount: activeItems.length,
    activeNetworkFilter: normalizedFilter,
  };

  const realEvents: EarningEventItem[] = [...(remoteData?.events ?? [])].sort(
    (a, b) => (b.timestamp || 0) - (a.timestamp || 0),
  );

  return {
    summary,
    networks: aggregateNetworks(Object.values(allSongMetrics)),
    songMetrics: displaySongMetrics,
    allSongMetrics,
    filteredSongs,
    events: realEvents,
  };
}
