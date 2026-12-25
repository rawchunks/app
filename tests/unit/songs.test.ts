// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { normalizeSong } from '@/lib/api/songs';
import type { Song } from '@/lib/schema';

const inspectorMocks = vi.hoisted(() => ({
  checksEnabled: false,
  voiceEligible: false,
}));

vi.mock('@/components/guide/owners', () => ({
  useCardGuide: vi.fn(),
}));

vi.mock('@/hooks/use-address', () => ({
  useSelectedUserAddress: () => ({ addresses: ['0x1111111111111111111111111111111111111111'] }),
}));

vi.mock('@/hooks/use-check', () => ({
  useCheck: () => ({
    check: null,
    isChecking: false,
    isEnabled: inspectorMocks.checksEnabled,
  }),
}));

vi.mock('@/hooks/use-studio', () => ({
  isVoiceEligible: () => inspectorMocks.voiceEligible,
}));

vi.mock('@/components/songs/voice', () => ({
  VoiceAction: () => React.createElement('button', { type: 'button', 'data-testid': 'voice-action' }, 'Voice'),
}));

vi.mock('@/components/songs/licenses', () => ({
  Licenses: () => React.createElement('div', { 'data-testid': 'licenses' }),
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
}));

vi.mock('@/lib/store', () => ({
  store: { playNext: vi.fn() },
}));

import { Inspector } from '@/components/songs/inspector';

function makeSong(overrides: Partial<Song> = {}): Song {
  return {
    id: 'song-1',
    title: 'Neon Horizon',
    creator: '0x1111111111111111111111111111111111111111',
    public: false,
    tags: ['Synthwave'],
    genres: ['Synthwave'],
    instruments: ['analog synth'],
    duration: 180,
    licenses: null,
    stream_price: null,
    license_price: null,
    url: 'https://cdn.example/song.wav',
    ...overrides,
  };
}

describe('normalizeSong null-safety & instruments', () => {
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
    expect(nullDraft.instruments).toEqual([]);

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

  it('parses valid numeric strings, zero values, and instruments arrays accurately', () => {
    const published = normalizeSong({
      id: 'p1',
      title: 'Live Remix',
      creator: '0x1',
      public: true,
      licenses: '0',
      stream_price: '0.025',
      license_price: 0,
      instruments: ['808 bass', 'analog synth'],
    });
    expect(published.licenses).toBe(0);
    expect(published.stream_price).toBe(0.025);
    expect(published.license_price).toBe(0);
    expect(published.instruments).toEqual(['808 bass', 'analog synth']);
  });
});

describe('Inspector draft vs published pricing display', () => {
  beforeEach(() => {
    inspectorMocks.checksEnabled = false;
    inspectorMocks.voiceEligible = false;
  });

  afterEach(() => {
    cleanup();
  });

  it('renders zero pricing and omits .finder-inspector-terms on unpublished NULL drafts when no tools are active', () => {
    const draft = makeSong();
    const { container } = render(
      React.createElement(Inspector, {
        song: draft,
        versions: [draft],
        albumTitle: null,
        albumCover: null,
        isPublished: false,
        isPlayingThis: false,
        onPlayToggle: vi.fn(),
        onSelectVersion: vi.fn(),
      }),
    );

    expect(container.querySelector('.finder-inspector-terms')).toBeNull();
    expect(container.textContent).not.toContain('/MIN');
    expect(container.textContent).not.toContain('LIC');
    expect(container.textContent).not.toContain('QTY');
  });

  it('renders a tools-only row without pricing on unpublished NULL drafts when similarity or voice tools are enabled', () => {
    inspectorMocks.checksEnabled = true;
    const draft = makeSong();
    const { container } = render(
      React.createElement(Inspector, {
        song: draft,
        versions: [draft],
        albumTitle: null,
        albumCover: null,
        isPublished: false,
        isPlayingThis: false,
        onPlayToggle: vi.fn(),
        onSelectVersion: vi.fn(),
        onCheckOriginality: vi.fn(),
      }),
    );

    const terms = container.querySelector('.finder-inspector-terms');
    expect(terms).not.toBeNull();
    expect(terms?.classList.contains('is-tools-only')).toBe(true);
    expect(container.querySelector('.finder-inspector-terms-list')).toBeNull();
    expect(container.textContent).not.toContain('/MIN');
    expect(container.textContent).not.toContain('QTY');
  });

  it('renders full pricing terms on published originals and stream-only rate on published remixes', () => {
    const liveOriginal = makeSong({
      public: true,
      metadata_cid: 'bafy-orig',
      chain_song_id: '1',
      stream_price: 0.01,
      license_price: 5,
      licenses: 20,
    });
    const { container, rerender } = render(
      React.createElement(Inspector, {
        song: liveOriginal,
        versions: [liveOriginal],
        albumTitle: null,
        albumCover: null,
        isPublished: true,
        isPlayingThis: false,
        onPlayToggle: vi.fn(),
        onSelectVersion: vi.fn(),
      }),
    );

    expect(container.textContent).toContain('$0.01/MIN');
    expect(container.textContent).toContain('$5 LIC');
    expect(container.textContent).toContain('20 QTY');

    const liveRemix = makeSong({
      id: 'remix-1',
      public: true,
      is_remix: true,
      source: 'song-1',
      metadata_cid: 'bafy-remix',
      chain_song_id: '2',
      stream_price: 0.02,
      license_price: 0,
      licenses: 0,
    });
    rerender(
      React.createElement(Inspector, {
        song: liveRemix,
        versions: [liveRemix],
        albumTitle: null,
        albumCover: null,
        isPublished: true,
        isPlayingThis: false,
        onPlayToggle: vi.fn(),
        onSelectVersion: vi.fn(),
      }),
    );

    expect(container.textContent).toContain('$0.02/MIN');
    expect(container.textContent).not.toContain('LIC');
    expect(container.textContent).not.toContain('QTY');
  });
});
