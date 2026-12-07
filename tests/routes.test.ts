import { describe, expect, it } from 'vitest';
import {
  marketCreator,
  marketPath,
  marketSong,
  normalizeSlugKey,
  parseRoute,
  videoId,
  videoPath,
} from '../src/lib/routes';
import { buildShareCopy, buildShareDisplayUrl, buildShareUrl } from '../src/lib/share';

describe('per-song slug routing & sharing', () => {
  it('routes /:creator/:song-slug to the dedicated public song stage', () => {
    expect(marketPath('malysh', 'Chasing the Antelope')).toBe('/malysh/Chasing-the-Antelope');
    expect(marketCreator('/malysh/Chasing-the-Antelope')).toBe('malysh');
    expect(marketSong('/malysh/Chasing-the-Antelope')).toBe('Chasing-the-Antelope');
    expect(parseRoute('/malysh/Chasing-the-Antelope')).toBe('song');
    expect(normalizeSlugKey('Chasing the Antelope')).toBe(normalizeSlugKey('Chasing-the-Antelope'));
  });

  it('keeps /:creator on the Creator Studio market view', () => {
    expect(marketCreator('/malysh')).toBe('malysh');
    expect(marketSong('/malysh')).toBeNull();
    expect(parseRoute('/malysh')).toBe('market');
    expect(parseRoute('/market')).toBe('market');
  });

  it('preserves studio, profile, dashboard, editor, and full-page video workstation routes', () => {
    expect(parseRoute('/')).toBe('studio');
    expect(parseRoute('/studio')).toBe('studio');
    expect(parseRoute('/profile')).toBe('profile');
    expect(parseRoute('/dashboard')).toBe('dashboard');
    expect(marketCreator('/dashboard')).toBeNull();
    expect(marketSong('/dashboard')).toBeNull();
    expect(marketCreator('/dashboard/extra')).toBeNull();
    expect(marketSong('/dashboard/extra')).toBeNull();
    expect(parseRoute('/editor/sng-123')).toBe('editor');
    expect(parseRoute('/video/sng-123')).toBe('video');
    expect(videoPath('sng-123')).toBe('/video/sng-123');
    expect(videoId('/video/sng-123')).toBe('sng-123');
    expect(marketCreator('/video/sng-123')).toBeNull();
    expect(marketSong('/video/sng-123')).toBeNull();
  });

  it('rejects removed legacy /market/:creator, /market/:creator/:song, and /my-page routes', () => {
    expect(marketCreator('/market/malysh')).toBeNull();
    expect(marketCreator('/market/malysh/song')).toBeNull();
    expect(marketSong('/market/malysh/song')).toBeNull();
    expect(parseRoute('/my-page')).not.toBe('profile');
  });

  it('builds share URLs and X post copy pointing directly to /:creator/:song-slug', () => {
    const url = buildShareUrl('malysh', 'Chasing the Antelope');
    expect(url.endsWith('/malysh/Chasing-the-Antelope')).toBe(true);
    expect(buildShareDisplayUrl('malysh', 'Chasing the Antelope')).toContain('/malysh/Chasing-the-Antelope');

    const copy = buildShareCopy({
      songId: 'sng-4803c94b-f77b-4781-9126-4ecc801e0c09',
      title: 'Chasing the Antelope',
      creator: 'malysh',
      creatorAddress: '0x4f5062Acf4009Fa24e94bd518a11b9e9BecD2E0e',
    });
    expect(copy).toContain('/malysh/Chasing-the-Antelope');
  });
});
