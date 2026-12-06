import { afterEach, describe, expect, it, vi } from 'vitest';
import { cachedAddress } from '../../src/lib/storage/account';
import type { Project } from '../../src/lib/storage/project';

const account = { address: '0x123', svmAddress: 'swig123', network: 'ethereum', updatedAt: 1 };

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('cached wallet display', () => {
  it.each(['unknown', 'connecting'])('retains the address while the wallet is %s', (status) => {
    expect(cachedAddress(account, 'ethereum', true, status)).toBe('0x123');
  });
  it('does not restore a disconnected wallet and symmetrically resolves EVM/SVM across networks', () => {
    expect(cachedAddress(account, 'ethereum', true, 'disconnected')).toBeNull();
    expect(cachedAddress(account, 'polygon', true, 'connecting')).toBe('0x123');
    expect(
      cachedAddress({ address: '', svmAddress: 'swig123', network: 'solana', updatedAt: 1 }, 'ethereum', true, 'connecting'),
    ).toBe('swig123');
  });
  it('keeps the Solana address separate from the EVM address', () => {
    expect(cachedAddress({ ...account, network: 'solana' }, 'solana', false, 'connecting')).toBe('swig123');
  });
});

describe('project cache', () => {
  const project = {
    song: { id: 'song', title: 'Session', creator: '0x123', url: 'master.wav' },
    stems: [],
    takes: [],
    commits: [],
  } as unknown as Project;

  it('restores saved project data for the same address and song across reloads', async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
    const writer = await import('../../src/lib/storage/project');
    writer.writeProject(project, '0x123');

    vi.resetModules();
    const reader = await import('../../src/lib/storage/project');
    expect(reader.readProject('song', '0x123')).toMatchObject(project);
    expect(reader.readProject('other', '0x123')).toBeNull();
    expect(reader.readProject('song', '0x456')).toBeNull();
  });

  it('does not conflate case-sensitive Solana addresses', async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
    const mod = await import('../../src/lib/storage/project');
    mod.writeProject(project, 'SwigA');
    expect(mod.readProject('song', 'swiga')).toBeNull();
  });

  it('restores the collection for the same wallet across reloads', async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
    const writer = await import('../../src/lib/storage/catalog');
    writer.writeSongs([project.song], '0x123');

    vi.resetModules();
    const reader = await import('../../src/lib/storage/catalog');
    expect([reader.readSongs('0x123'), reader.readSongs('0x456')]).toEqual([[project.song], null]);
  });

  it('restores the public catalogue independently of personal collections', async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
    const publicSong = { ...project.song, id: 'public', public: true };
    const writer = await import('../../src/lib/storage/catalog');
    writer.writeSongs([project.song], '0x123');
    writer.writeSongs([publicSong]);

    vi.resetModules();
    const reader = await import('../../src/lib/storage/catalog');
    expect([reader.readSongs(), reader.readSongs('0x123'), reader.readSongs('0x456')]).toEqual([
      [publicSong],
      [project.song],
      null,
    ]);
  });
});
