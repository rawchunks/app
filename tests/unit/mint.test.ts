import { describe, expect, it } from 'vitest';
import { mintSong, type Mint, type Registry } from '../../src/lib/mint';
import type { Song } from '../../src/lib/schema';

function registry() {
  let song: Song = {
    id: 'song',
    title: 'Song',
    creator: 'creator',
    public: false,
    tags: [],
    licenses: 10,
    license_price: 25,
    stream_price: 0.02,
    url: 'audio.wav',
  };
  let progress: Mint | null = null;
  let chain: Mint | null = null;
  let sends = 0;
  let failSave = false;
  let failConfirm = false;
  const calls: string[] = [];
  const api: Registry = {
    load: async () => ({ ...song }),
    save: async (updates) => {
      calls.push('save');
      if (failSave && updates.chain_song_id) throw new Error('Database unavailable');
      song = { ...song, ...updates };
      return song;
    },
    read: () => progress,
    write: (mint) => { progress = mint; },
    prepare: async () => ({ network: 'network', cid: 'metadata', after: '0', submitted: false }),
    verify: async (_song, mint) => {
      calls.push('verify');
      if (!chain || mint.id !== chain.id || mint.cid !== chain.cid || mint.network !== chain.network) {
        throw new Error('Mint mismatch');
      }
    },
    find: async () => chain,
    preflight: async () => {},
    send: async (_song, mint) => {
      expect(progress?.submitted).toBe(true);
      sends++;
      chain = { ...mint, hash: 'transaction', id: '1' };
      return { ...mint, hash: 'transaction' };
    },
    confirm: async (_song, mint) => {
      if (failConfirm) throw new Error('Receipt unavailable');
      return { ...mint, id: '1' };
    },
  };
  return {
    api,
    calls,
    get song() { return song; },
    get sends() { return sends; },
    get progress() { return progress; },
    set progress(mint: Mint | null) { progress = mint; },
    set chain(mint: Mint | null) { chain = mint; },
    set failSave(value: boolean) { failSave = value; },
    set failConfirm(value: boolean) { failConfirm = value; },
  };
}

describe('mint reuse', () => {
  it('mints once across repeated release and download requests', async () => {
    const state = registry();
    for (let request = 0; request < 3; request++) {
      expect((await mintSong(state.api)).chain_song_id).toBe('1');
    }
    expect(state.sends).toBe(1);
    expect(state.progress).toBeNull();
    expect(state.song.public).toBe(false);
  });

  it('retains a confirmed mint when saving fails and retries only persistence', async () => {
    const state = registry();
    state.failSave = true;
    await expect(mintSong(state.api)).rejects.toThrow('Database unavailable');
    expect(state.progress?.id).toBe('1');
    state.failSave = false;
    expect((await mintSong(state.api)).chain_song_id).toBe('1');
    expect(state.sends).toBe(1);
  });

  it('retains the transaction hash when receipt retrieval fails', async () => {
    const state = registry();
    state.failConfirm = true;
    await expect(mintSong(state.api)).rejects.toThrow('Receipt unavailable');
    expect(state.progress?.hash).toBe('transaction');
    state.failConfirm = false;
    await mintSong(state.api);
    expect(state.sends).toBe(1);
  });

  it('recovers a successful mint when its transaction response was lost', async () => {
    const state = registry();
    state.progress = { network: 'network', cid: 'metadata', after: '0', submitted: true };
    state.chain = { ...state.progress, id: '1', hash: 'transaction' };
    expect((await mintSong(state.api)).chain_song_id).toBe('1');
    expect(state.sends).toBe(0);
  });

  it('blocks another submission while the previous outcome is unknown', async () => {
    const state = registry();
    state.progress = { network: 'network', cid: 'metadata', after: '0', submitted: true };
    await expect(mintSong(state.api)).rejects.toThrow('awaiting confirmation');
    expect(state.sends).toBe(0);
  });

  it('does not remint an invalid saved chain link', async () => {
    const state = registry();
    await mintSong(state.api);
    state.chain = { network: 'different-network', cid: 'metadata', after: '0', submitted: true, id: '1' };
    await expect(mintSong(state.api)).rejects.toThrow('Mint mismatch');
    expect(state.sends).toBe(1);
  });

  it('verifies the saved mint before attempting any further persistence', async () => {
    const state = registry();
    await mintSong(state.api);
    state.calls.length = 0;
    await mintSong(state.api);
    expect(state.calls).toEqual(['verify']);
  });

  it('never writes network or metadata_cid to the database before confirmation succeeds', async () => {
    const state = registry();
    state.failConfirm = true;
    await expect(mintSong(state.api)).rejects.toThrow('Receipt unavailable');
    expect(state.calls).toEqual([]);
    expect(state.song.network).toBeUndefined();
    expect(state.song.metadata_cid).toBeUndefined();
    expect(state.song.chain_song_id).toBeUndefined();
  });

  it('persists pricing atomically only after confirmation and leaves NULL drafts untouched on failure', async () => {
    const pricing = { stream_price: 0.03, license_price: 15, licenses: 40 };
    const savedPayloads: Partial<Song>[] = [];
    let draft: Song = {
      id: 'draft-1',
      title: 'Draft',
      creator: 'creator',
      public: false,
      tags: [],
      licenses: null,
      license_price: null,
      stream_price: null,
      url: 'audio.wav',
    };
    let progress: Mint | null = null;
    let chain: Mint | null = null;
    let failSend = true;
    const reg: Registry = {
      load: async () => ({ ...draft }),
      save: async (updates) => {
        savedPayloads.push(updates);
        draft = { ...draft, ...updates };
        return draft;
      },
      read: () => progress,
      write: (m) => { progress = m; },
      prepare: async () => ({ network: 'eip155:84532', cid: 'cid-1', after: '0', submitted: false, pricing }),
      verify: async (_s, m) => {
        if (!chain || chain.id !== m.id || chain.cid !== m.cid) throw new Error('Mismatch');
      },
      find: async () => chain,
      preflight: async () => {},
      send: async (_s, m) => {
        if (failSend) {
          progress = { ...m, submitted: false };
          throw new Error('User rejected');
        }
        chain = { ...m, hash: '0xtx', id: '7' };
        return { ...m, hash: '0xtx' };
      },
      confirm: async (_s, m) => ({ ...m, id: '7' }),
    };

    await expect(mintSong(reg)).rejects.toThrow('User rejected');
    expect(savedPayloads).toEqual([]);
    expect(draft.licenses).toBeNull();
    expect(draft.stream_price).toBeNull();
    expect(draft.license_price).toBeNull();

    failSend = false;
    const minted = await mintSong(reg);
    expect(savedPayloads).toEqual([
      {
        metadata_cid: 'cid-1',
        network: 'eip155:84532',
        chain_song_id: '7',
        tx_hash: '0xtx',
        stream_price: 0.03,
        license_price: 15,
        licenses: 40,
      },
    ]);
    expect(minted.licenses).toBe(40);
    expect(minted.license_price).toBe(15);
    expect(minted.stream_price).toBe(0.03);
  });

  it('omits immutable pricing keys when saving a cross-mode second-network mint', async () => {
    const savedPayloads: Partial<Song>[] = [];
    let song: Song = {
      id: 'cross-1',
      title: 'Cross Mode',
      creator: 'creator',
      public: false,
      tags: [],
      metadata_cid: 'existing-cid',
      licenses: 20,
      license_price: 5,
      stream_price: 0.01,
      url: 'audio.wav',
    };
    let progress: Mint | null = null;
    let chain: Mint | null = null;
    const reg: Registry = {
      load: async () => ({ ...song }),
      save: async (updates) => {
        savedPayloads.push(updates);
        song = { ...song, ...updates };
        return song;
      },
      read: () => progress,
      write: (m) => { progress = m; },
      prepare: async () => ({
        network: 'eip155:8453',
        cid: 'existing-cid',
        after: '0',
        submitted: false,
        pricing: { stream_price: 0.01, license_price: 5, licenses: 20 },
      }),
      verify: async () => {},
      find: async () => chain,
      preflight: async () => {},
      send: async (_s, m) => {
        chain = { ...m, hash: '0xtx2', id: '9' };
        return { ...m, hash: '0xtx2' };
      },
      confirm: async (_s, m) => ({ ...m, id: '9' }),
    };

    await mintSong(reg);
    expect(savedPayloads).toEqual([
      {
        metadata_cid: 'existing-cid',
        network: 'eip155:8453',
        chain_song_id: '9',
        tx_hash: '0xtx2',
      },
    ]);
  });

  it('re-prepares after find() returns null when cached mint fails matches(), but recovers without re-minting if found on-chain', async () => {
    const oldPricing = { stream_price: 0.01, license_price: 5, licenses: 20 };
    const newPricing = { stream_price: 0.05, license_price: 10, licenses: 50 };
    let prepareCalls = 0;
    let sendCalls = 0;
    const saved: Partial<Song>[] = [];
    let progress: Mint | null = {
      network: 'eip155:84532',
      cid: 'old-cid',
      after: '0',
      submitted: false,
      pricing: oldPricing,
    };
    let onChain: Mint | null = null;
    const baseDraft: Song = {
      id: 'retry-1',
      title: 'Retry',
      creator: 'creator',
      public: false,
      tags: [],
      licenses: null,
      license_price: null,
      stream_price: null,
      url: 'audio.wav',
    };
    const makeReg = (): Registry => ({
      load: async () => ({ ...baseDraft }),
      save: async (updates) => {
        saved.push(updates);
        return { ...baseDraft, ...updates };
      },
      read: () => progress,
      write: (m) => { progress = m; },
      matches: (_s, m) => m.pricing?.stream_price === newPricing.stream_price,
      prepare: async () => {
        prepareCalls++;
        return { network: 'eip155:84532', cid: 'new-cid', after: '0', submitted: false, pricing: newPricing };
      },
      verify: async () => {},
      find: async () => onChain,
      preflight: async () => {},
      send: async (_s, m) => {
        sendCalls++;
        return { ...m, hash: '0xnew' };
      },
      confirm: async (_s, m) => ({ ...m, id: '12' }),
    });

    // Not found on-chain -> re-prepares with new pricing
    await mintSong(makeReg());
    expect(prepareCalls).toBe(1);
    expect(sendCalls).toBe(1);
    expect(saved[0]).toMatchObject({ metadata_cid: 'new-cid', ...newPricing });

    // Found on-chain -> recovers original mint & original pricing without re-preparing or re-sending
    prepareCalls = 0;
    sendCalls = 0;
    saved.length = 0;
    progress = { network: 'eip155:84532', cid: 'old-cid', after: '0', submitted: false, pricing: oldPricing };
    onChain = { ...progress, id: '11', submitted: true };
    await mintSong(makeReg());
    expect(prepareCalls).toBe(0);
    expect(sendCalls).toBe(0);
    expect(saved[0]).toMatchObject({ metadata_cid: 'old-cid', chain_song_id: '11', ...oldPricing });
  });
});
