import type { GuideFlow, GuideStep } from '../types';
import { PROFILE_FORM_STEP_COPY } from './account';

const YOUR_SONGS_STEP_COPY = {
  title: 'Your songs',
  description: 'Browse drafts, remixes and albums in MY SONGS. Scroll or tap LIBRARY for Albums, Playlists and Voices.',
  target: 'workspace.songs-heading',
  owner: 'workspace',
} as const;

export const CATALOG_STEPS: Record<string, GuideStep> = {
  W1: {
    id: 'W1',
    ...YOUR_SONGS_STEP_COPY,
  },
  W2: {
    id: 'W2',
    title: 'Change song details',
    description: 'Edit the title, genre, artwork and selling terms here. Save when you are ready.',
    target: 'song-details.form',
    owner: 'workspace',
  },
  W3: {
    id: 'W3',
    title: 'Open the Editor',
    description: 'Choose AUDIO EDITOR to work on this track. Editing a published version starts a new editable version.',
    target: 'card.editor-item',
    owner: 'workspace',
  },
  W4: {
    id: 'W4',
    title: 'Review publication',
    description: 'Check the track and selling terms. CONFIRM & PUBLISH lists it on Market.',
    target: 'publish.review',
    owner: 'workspace',
  },
  G1: {
    id: 'G1',
    title: 'Filter your metrics',
    description: 'Filter releases by network, inspect profit and play counts, or search your published catalog.',
    target: 'dashboard.toolbar',
    owner: 'dashboard',
  },
  G2: {
    id: 'G2',
    title: 'Lists and charts',
    description: 'Switch between the paginated release ledger and interactive timeline charts.',
    target: 'dashboard.view-bar',
    owner: 'dashboard',
  },
  G3: {
    id: 'G3',
    title: 'Manage published releases',
    description: 'Play tracks, review license sales, direct a video, or add published singles to albums.',
    target: 'dashboard.content',
    owner: 'dashboard',
  },
  M1: {
    id: 'M1',
    title: 'Find a track',
    description: 'Search by title, creator or tag. Use Latest or Oldest to change the order.',
    target: 'market.search',
    owner: 'market',
  },
  M2: {
    id: 'M2',
    title: 'Filter by creator',
    description: 'Search the creator list and choose whose tracks to show.',
    target: 'market.creator-menu',
    owner: 'market',
  },
  M3: {
    id: 'M3',
    title: 'Filter by genre',
    description: 'Choose the genres you want. Clear the filters to see the full list again.',
    target: 'market.genre-menu',
    owner: 'market',
  },
  M4: {
    id: 'M4',
    title: 'Listen to a track',
    description: "Use Stream to listen. The card shows the track's price per minute.",
    target: 'card.stream',
    owner: 'market',
  },
  M5: {
    id: 'M5',
    title: 'Review a license',
    description: 'A commercial license gives you stem access and remix rights. Choose your payment method here.',
    target: 'license.review',
    owner: 'market',
  },
  K1: {
    id: 'K1',
    ...YOUR_SONGS_STEP_COPY,
  },
  K2: {
    id: 'K2',
    title: 'Your licenses',
    description: 'Licenses holds tracks you licensed. Open AUDIO EDITOR on a licensed copy to start a remix.',
    target: 'workspace.licenses-folder',
    owner: 'workspace',
  },
  K3: {
    id: 'K3',
    title: 'Your albums',
    description: 'MY ALBUMS lists your albums, covers and publication status.',
    target: 'workspace.albums-heading',
    owner: 'workspace',
  },
  K4: {
    id: 'K4',
    title: 'Your voices',
    description: 'MY VOICES shows saved voices and their preparation status. Use the sample button to preview one.',
    target: 'workspace.voices-heading',
    owner: 'workspace',
  },
  K5: {
    id: 'K5',
    title: 'Choose a song version',
    description: 'Use the numbered version pills to choose the version you want to hear or work on.',
    target: 'card.version-menu',
    owner: 'card',
  },
  K6: {
    id: 'K6',
    ...PROFILE_FORM_STEP_COPY,
    owner: 'profile',
  },
  K7: {
    id: 'K7',
    title: 'Listen to your track',
    description: 'Use the play button to listen to this version.',
    target: 'card.stream',
    owner: 'workspace',
  },
};

export const CATALOG_FLOW_DEFS: Array<Omit<GuideFlow, 'steps'> & { stepIds: string[] }> = [
  {
    id: 'profile',
    label: 'Workspace',
    version: 2,
    pages: ['profile'],
    stepIds: ['W1', 'W2', 'W3', 'W4'],
  },
  {
    id: 'dashboard',
    label: 'Dashboard',
    version: 2,
    pages: ['dashboard'],
    stepIds: ['G1', 'G2', 'G3'],
  },
  {
    id: 'market',
    label: 'Market',
    version: 2,
    pages: ['market'],
    stepIds: ['M1', 'M2', 'M3', 'M4', 'M5'],
  },
  {
    id: 'catalog',
    label: 'Catalog and versions',
    version: 2,
    pages: ['profile', 'market'],
    stepIds: ['K1', 'K2', 'K3', 'K4', 'K5', 'K6', 'K7'],
  },
];
