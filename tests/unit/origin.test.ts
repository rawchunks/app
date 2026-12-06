import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('frontend API routing', () => {
  it.each(['https://app.rawchunks.space', 'https://rawchunks.vercel.app', 'http://localhost:3001'])(
    'sends consent to the configured API from %s',
    async (origin) => {
      vi.stubGlobal('window', { location: { origin } });
      const requests: { url: string; headers: Headers }[] = [];
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        requests.push({ url, headers: new Headers(init.headers) });
        return new Response('{}', { status: 200 });
      });
      const { api, API_URL } = await import('../../src/lib/api/client');
      const { store } = await import('../../src/lib/store');
      store.setUserAddress(`0x${'a'.repeat(40)}`);
      await api.fetch('/api/user/consent', { method: 'POST' });
      expect(API_URL.endsWith('/')).toBe(false);
      expect(requests[0].url).toBe(`${API_URL}/api/user/consent`);
      expect(requests[0].headers.get('x-session-user-address')).toBe(`0x${'a'.repeat(40)}`);
    },
  );

  it('routes relative account reads to the configured HTTPS API from any browser origin', async () => {
    vi.stubGlobal('window', { location: { origin: 'https://another-host.invalid' } });
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      return new Response('{}');
    });
    const { api, API_URL } = await import('../../src/lib/api/client');
    await api.fetch('/api/user/consent/account');
    expect(urls).toEqual([`${API_URL}/api/user/consent/account`]);
  });
});
