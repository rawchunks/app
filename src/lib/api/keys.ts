import { canonical } from '../address';
import type { Song } from '../schema';

export const keys = {
  songs: {
    all: ['songs'] as const,
    public: ['songs', 'public'] as const,
    creatorAll: ['songs', 'creator'] as const,
    creator: (address?: string | null, limit = 100) =>
      ['songs', 'creator', canonical(address), limit] as const,
    paginatedAll: ['songs', 'paginated'] as const,
    paginated: (options: {
      sort?: string;
      limit?: number;
      offset?: number;
      creator?: string;
      genre?: string;
      search?: string;
      sinceMinutes?: number;
    }) =>
      [
        'songs',
        'paginated',
        options.sort ?? 'new',
        options.limit ?? 20,
        options.offset ?? 0,
        options.creator ?? '',
        options.genre ?? '',
        options.search ?? '',
        options.sinceMinutes ?? 0,
      ] as const,
    detail: (songId: string, viewer?: string | null) =>
      ['songs', 'detail', songId, canonical(viewer) || 'public'] as const,
    meta: (songId: string) => ['songs', 'meta', songId] as const,
    lyrics: (songId: string) => ['songs', 'lyrics', songId] as const,
    score: (songId: string, url?: string | null) =>
      ['songs', 'score', songId, url ?? ''] as const,
  },
  market: {
    all: ['market', 'folds'] as const,
    folds: (limit: number, windowMinutes: number) =>
      ['market', 'folds', limit, windowMinutes] as const,
  },
  albums: {
    all: ['albums'] as const,
    public: ['albums', 'public'] as const,
    creator: (address?: string | null) => ['albums', 'creator', canonical(address)] as const,
    detail: (albumId?: string | null, viewer?: string | null) =>
      ['albums', 'detail', albumId, canonical(viewer) || 'public'] as const,
  },
  playlists: {
    all: ['playlists'] as const,
    public: (limit = 50) => ['playlists', 'public', limit] as const,
    creator: (address?: string | null) => ['playlists', 'creator', canonical(address)] as const,
    detail: (playlistId: string) => ['playlists', 'detail', playlistId] as const,
  },
  social: {
    creator: (address: string, viewer?: string | null) =>
      ['creator-social', canonical(address), canonical(viewer) || 'anon'] as const,
    comments: (songId: string) => ['song-comments', songId] as const,
  },
  license: {
    all: (songId: string) => ['license', songId] as const,
    song: (song: Song, evmAddress: string | null, svmAddress: string | null) =>
      [
        'license',
        song.id,
        song.network,
        song.chain_song_id,
        song.metadata_cid,
        evmAddress ? canonical(evmAddress) : null,
        svmAddress,
      ] as const,
    allocation: (metadataCid?: string | null) => ['allocation', metadataCid] as const,
  },
  earnings: {
    all: ['earnings'] as const,
    creator: (address?: string | null) => ['earnings', 'creator', canonical(address)] as const,
  },
  genres: {
    covers: ['genres', 'covers'] as const,
  },
  options: {
    all: ['options'] as const,
  },
  voices: {
    list: (address?: string | null) => ['voices', address ? canonical(address) : null] as const,
  },
  balances: {
    multi: (evm: string | null, svm: string | null, networks: string) =>
      ['multichain-balances', evm, svm, networks] as const,
  },
  swig: {
    status: (
      adminAddress: string | null,
      network?: string,
      rpcUrl?: string,
      assetAddress?: string,
      swigAddress?: string | null,
    ) => ['swig', adminAddress, network, rpcUrl, assetAddress, swigAddress] as const,
  },
  consent: {
    user: (address?: string | null) => ['disclaimer-consent', canonical(address)] as const,
  },
  guides: {
    user: (address?: string | null) => ['guides', canonical(address)] as const,
  },
  history: {
    song: (songId: string) => ['editing-history', songId] as const,
  },
  credits: {
    account: (address?: string | null) => ['credits', canonical(address)] as const,
    promo: ['credits', 'promo'] as const,
  },
  profile: {
    all: ['profile'] as const,
    user: (address?: string | null) => ['profile', canonical(address)] as const,
    batch: (addresses: readonly string[]) => ['profile', 'batch', ...addresses] as const,
  },
  check: {
    song: (songId: string, address: string) => ['check', songId, canonical(address)] as const,
  },
} as const;
