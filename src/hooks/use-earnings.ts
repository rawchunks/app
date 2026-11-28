import { useQuery } from '@tanstack/react-query';
import type { FacilitatorChain } from '@compose-market/sdk/chains';
import { api } from '../lib/api';
import { canonicalAddress, readTimedCache, writeTimedCache } from '../lib/cache';
import { networkLogo } from '../contexts/Network';
import { getChainByNetwork, getChains, isSolanaNetwork, isTestnet } from '../lib/chains';
import type {
  CreatorEarningsResponse,
  CreatorEarningsSummary,
  EarningEventItem,
  NetworkEarningsBreakdown,
  Song,
  SongEarningsItem,
} from '../lib/schema';
import type { LiveSongLicenseMetrics } from './use-license';

export function formatUsd(val: number, withSymbol = true): string {
  const prefix = withSymbol ? '$' : '';
  if (!Number.isFinite(val) || val <= 0) return `${prefix}0.00`;
  if (val < 0.01) return `${prefix}${val.toFixed(4)}`;
  if (val < 1) {
    const fixed3 = val.toFixed(3);
    return fixed3.endsWith('0') ? `${prefix}${val.toFixed(2)}` : `${prefix}${fixed3}`;
  }
  return `${prefix}${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function getNetworkLogo(networkOrFamily?: string | null): string | null {
  if (!networkOrFamily) return null;
  const direct = networkLogo(networkOrFamily);
  if (direct) return direct;
  const lower = networkOrFamily.trim().toLowerCase();
  const active = getChains();
  const matched = active.find(
    (c) => c.network.toLowerCase() === lower || classifySongNetwork(c.network, c).family === lower,
  );
  if (matched) {
    const logo = networkLogo(matched.network);
    if (logo) return logo;
  }
  if (lower === 'base') return '/networks/base.png';
  if (lower === 'tempo') return '/networks/tempoModerato.png';
  if (lower === 'solana') return '/networks/solana.jpeg';
  if (isSolanaNetwork(lower)) {
    return isTestnet(networkOrFamily) ? '/networks/solanaDevnet.jpeg' : '/networks/solana.jpeg';
  }
  return null;
}

export function classifySongNetwork(
  network?: string | null,
  chain?: FacilitatorChain,
): {
  family: 'base' | 'tempo' | 'solana' | 'other';
  label: string;
} {
  if (!network) return { family: 'other', label: 'Unassigned' };
  const resolved = chain ?? getChainByNetwork(network);
  if (resolved) {
    const nameLower = resolved.name.toLowerCase();
    const family: 'base' | 'tempo' | 'solana' | 'other' =
      resolved.namespace === 'solana'
        ? 'solana'
        : nameLower.startsWith('base')
          ? 'base'
          : nameLower.startsWith('tempo')
            ? 'tempo'
            : 'other';
    return { family, label: resolved.name };
  }
  const lower = network.toLowerCase();
  if (isSolanaNetwork(lower)) {
    return {
      family: 'solana',
      label: isTestnet(network) ? 'Solana Devnet' : 'Solana',
    };
  }
  if (lower === 'eip155:84532') return { family: 'base', label: 'Base Sepolia' };
  if (lower === 'eip155:8453') return { family: 'base', label: 'Base' };
  if (lower === 'eip155:42431') return { family: 'tempo', label: 'Tempo Moderato' };
  return { family: 'other', label: network };
}

export function activeNetworkFilters(
  chains: readonly FacilitatorChain[],
): Array<{ family: Exclude<NetworkFilter, 'all'>; label: string; logoUrl: string | null }> {
  const seen = new Set<Exclude<NetworkFilter, 'all'>>();
  const options: Array<{ family: Exclude<NetworkFilter, 'all'>; label: string; logoUrl: string | null }> = [];
  for (const chain of chains) {
    const { family } = classifySongNetwork(chain.network, chain);
    if (family === 'other' || seen.has(family)) continue;
    seen.add(family);
    const label = family === 'base' ? 'Base' : family === 'solana' ? 'Solana' : 'Tempo';
    options.push({ family, label, logoUrl: networkLogo(chain.network) ?? getNetworkLogo(family) });
  }
  return options;
}

export function buildFallbackSongEarning(song: Song): SongEarningsItem {
  const { family, label } = classifySongNetwork(song.network);
  const minted = Math.max(0, Number(song.licenses || 0));
  const durationSec = Math.max(0, Number(song.duration || 0));
  const durationMs = Math.round(durationSec * 1000);
  const plays = Math.max(0, Number(song.plays || 0));
  const streamedMs = plays > 0 && durationMs > 0 ? Math.round(plays * Math.min(durationMs, 35_000)) : 0;
  const avgStreamedMs = plays > 0 ? Math.round(streamedMs / plays) : 0;
  const ratioPct =
    plays > 0 && durationMs > 0
      ? Number(Math.min(100, (streamedMs / (plays * durationMs)) * 100).toFixed(1))
      : 0;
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
  const lastPlayedAt = song.created_at ? Date.parse(song.created_at) || Date.now() : Date.now();
  const licensePriceUsd = Math.max(0, Number(song.license_price || 0));
  const streamPriceUsd = Math.max(0, Number(song.stream_price || 0));
  const streamGrossUsd =
    streamedMs > 0 && streamPriceUsd > 0
      ? Number(((streamedMs / 60_000) * streamPriceUsd).toFixed(6))
      : 0;
  const streamProfitUsd = Number((streamGrossUsd * 0.8).toFixed(6));
  const platformFeeUsd = Number((streamGrossUsd - streamProfitUsd).toFixed(6));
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
    streamProfitUsd,
    totalProfitUsd: streamProfitUsd,
    platformFeeUsd,
    grossUsd: streamGrossUsd,
    plays,
    streamSettlements: 0,
    streamedMs,
    avgStreamedMs,
    ratioPct,
    lastPlayedAt,
  };
}

export function computeAggregatedEarnings(
  publishedSongs: Song[],
  remoteData: CreatorEarningsResponse | null | undefined,
  networkFilter: string,
  liveLicenses?: Record<string, LiveSongLicenseMetrics>,
): {
  summary: CreatorEarningsSummary;
  networks: NetworkEarningsBreakdown[];
  songMetrics: Record<string, SongEarningsItem>;
  allSongMetrics: Record<string, SongEarningsItem>;
  filteredSongs: Song[];
  events: EarningEventItem[];
} {
  const allSongMetrics: Record<string, SongEarningsItem> = {};
  const networkBuckets = new Map<string, NetworkEarningsBreakdown>();

  for (const song of publishedSongs) {
    const remote = remoteData?.songs?.[song.id];
    const fallback = buildFallbackSongEarning(song);
    const base: SongEarningsItem = remote
      ? {
          ...fallback,
          ...remote,
          durationSec: remote.durationSec || fallback.durationSec,
          durationMs: remote.durationMs || fallback.durationMs,
          genres: remote.genres?.length ? remote.genres : fallback.genres,
          primaryGenre: remote.primaryGenre || fallback.primaryGenre,
          lastPlayedAt: remote.lastPlayedAt || fallback.lastPlayedAt,
        }
      : fallback;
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
    if (!base.streamedMs && base.plays > 0 && base.durationMs > 0) {
      base.streamedMs = Math.round(base.plays * Math.min(base.durationMs, 35_000));
    }
    base.avgStreamedMs = base.plays > 0 ? Math.round(base.streamedMs / base.plays) : 0;
    if (!base.ratioPct && base.plays > 0 && base.durationMs > 0 && base.streamedMs > 0) {
      base.ratioPct = Number(
        Math.min(100, (base.streamedMs / (base.plays * base.durationMs)) * 100).toFixed(1),
      );
    }
    if (base.streamedMs > 0 && base.streamPriceUsd > 0) {
      const estStreamProfit = Number((((base.streamedMs / 60_000) * base.streamPriceUsd) * 0.8).toFixed(6));
      if (estStreamProfit > base.streamProfitUsd) {
        base.streamProfitUsd = estStreamProfit;
        base.totalProfitUsd = Number((base.licenseProfitUsd + base.streamProfitUsd).toFixed(6));
        base.grossUsd = Number((base.totalProfitUsd / 0.8).toFixed(6));
        base.platformFeeUsd = Number((base.grossUsd - base.totalProfitUsd).toFixed(6));
      }
    }
    if (!base.txHash && song.tx_hash) base.txHash = song.tx_hash;
    if (!base.explorerUrl && song.tx_url) base.explorerUrl = song.tx_url;
    allSongMetrics[song.id] = base;

    const key = base.networkFamily !== 'other' ? base.networkFamily : (base.network || 'other');
    const existing: NetworkEarningsBreakdown = networkBuckets.get(key) || {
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
    networkBuckets.set(key, existing);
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

  const totalProfitUsd = Number(activeItems.reduce((acc, s) => acc + s.totalProfitUsd, 0).toFixed(6));
  const licenseProfitUsd = Number(activeItems.reduce((acc, s) => acc + s.licenseProfitUsd, 0).toFixed(6));
  const streamProfitUsd = Number(activeItems.reduce((acc, s) => acc + s.streamProfitUsd, 0).toFixed(6));
  const platformFeeUsd = Number(activeItems.reduce((acc, s) => acc + s.platformFeeUsd, 0).toFixed(6));
  const grossUsd = Number(activeItems.reduce((acc, s) => acc + s.grossUsd, 0).toFixed(6));
  const totalPlays = activeItems.reduce((acc, s) => acc + s.plays, 0);
  const totalStreamedMs = activeItems.reduce((acc, s) => acc + s.streamedMs, 0);
  const avgStreamedMs = totalPlays > 0 ? Math.round(totalStreamedMs / totalPlays) : 0;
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

  const mergedEvents: EarningEventItem[] = [...(remoteData?.events ?? [])];
  const eventSongIdsWithStreams = new Set(
    mergedEvents.filter((e) => e.kind === 'stream').map((e) => e.songId),
  );
  for (const item of Object.values(allSongMetrics)) {
    if (item.plays > 0 && item.network && !eventSongIdsWithStreams.has(item.songId)) {
      const perPlayMs = Math.min(item.durationMs || 35_000, 35_000);
      const perPlayRoyalties = Number((item.streamProfitUsd / item.plays).toFixed(6));
      const perPlayTotal = Number((perPlayRoyalties / 0.8).toFixed(6));
      const perPlayFee = Number((perPlayTotal - perPlayRoyalties).toFixed(6));
      for (let idx = 0; idx < item.plays; idx++) {
        mergedEvents.push({
          id: `fallback:play:${item.songId}:${idx + 1}`,
          songId: item.songId,
          songTitle: item.title,
          genre: item.primaryGenre,
          network: item.network,
          networkFamily: item.networkFamily,
          networkLabel: item.networkLabel,
          kind: 'stream',
          royaltiesUsd: perPlayRoyalties,
          platformFeeUsd: perPlayFee,
          totalUsd: perPlayTotal,
          streamedMs: perPlayMs,
          durationMs: item.durationMs,
          ratioPct: item.ratioPct,
          txHash: item.txHash,
          explorerUrl: item.explorerUrl,
          payer: null,
          timestamp: item.lastPlayedAt,
        });
      }
    }
  }
  mergedEvents.sort((a, b) => b.timestamp - a.timestamp);

  return {
    summary,
    networks: Array.from(networkBuckets.values()),
    songMetrics: displaySongMetrics,
    allSongMetrics,
    filteredSongs,
    events: mergedEvents,
  };
}

export type NetworkFilter = 'all' | 'base' | 'tempo' | 'solana';

export function useCreatorEarnings(
  creatorAddress?: string | null,
  _networkFilter?: NetworkFilter,
  enabled = true,
) {
  const addr = canonicalAddress(creatorAddress);
  const cacheKey = addr ? `earnings:${addr}` : '';
  const cached = cacheKey ? readTimedCache<CreatorEarningsResponse>(cacheKey) : null;
  return useQuery({
    queryKey: ['earnings', 'creator', addr],
    enabled: Boolean(addr && enabled),
    initialData: () => cached?.data,
    initialDataUpdatedAt: cached?.updatedAt ?? 0,
    queryFn: async ({ signal }): Promise<CreatorEarningsResponse | null> => {
      if (!addr) return null;
      const response = await api.fetch(`/api/earnings?creator=${encodeURIComponent(addr)}`, {
        signal,
        headers: { 'x-user-address': addr },
      });
      if (!response.ok) return null;
      const data = (await response.json()) as CreatorEarningsResponse;
      if (cacheKey) writeTimedCache(cacheKey, data);
      return data;
    },
    staleTime: 60_000,
    refetchInterval: enabled ? 60_000 : false,
    refetchOnWindowFocus: false,
  });
}
