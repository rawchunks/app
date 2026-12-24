// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeSong } from '@/lib/api/songs';

describe('normalizeSong null-safety', () => {
  it('preserves NULL, undefined, empty strings, booleans, and non-finite pricing as null instead of 0', () => {
    const nullDraft = normalizeSong({
      id: 'd1',
      title: 'Draft',
      creator: '0x1',
      public: false,
      licenses: null,
      stream_price: null,
      license_price: null,
    });
    expect(nullDraft.licenses).toBeNull();
    expect(nullDraft.stream_price).toBeNull();
    expect(nullDraft.license_price).toBeNull();

    const malformed = normalizeSong({
      id: 'd2',
      title: 'Bad',
      creator: '0x1',
      licenses: '3.5',
      stream_price: '   ',
      license_price: false,
    });
    expect(malformed.licenses).toBeNull();
    expect(malformed.stream_price).toBeNull();
    expect(malformed.license_price).toBeNull();
  });

  it('parses valid numeric strings and zero values accurately', () => {
    const published = normalizeSong({
      id: 'p1',
      title: 'Live Remix',
      creator: '0x1',
      public: true,
      licenses: '0',
      stream_price: '0.025',
      license_price: 0,
    });
    expect(published.licenses).toBe(0);
    expect(published.stream_price).toBe(0.025);
    expect(published.license_price).toBe(0);
  });
});

