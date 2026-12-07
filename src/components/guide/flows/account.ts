import type { GuideFlow, GuideStep } from '../types';

export const PROFILE_FORM_STEP_COPY = {
  title: 'Edit your profile',
  description: 'Set your public nickname, bio and avatar here. SAVE PROFILE updates your profile.',
  target: 'account.profile-form',
} as const;

export const ACCOUNT_STEPS: Record<string, GuideStep> = {
  A1: {
    id: 'A1',
    title: 'Your account',
    description: 'Open Account to check your connection and profile.',
    target: 'account.panel',
    owner: 'account',
    alternate: ['Sign in to keep your songs, voices and licenses in your workspace.'],
  },
  A2: {
    id: 'A2',
    title: 'Credits and Session',
    description: 'Open Credits & Session to choose how you pay for Studio tasks and streaming.',
    target: 'funding.compartments',
    owner: 'account',
  },
  A3: {
    id: 'A3',
    title: 'Profile and guides',
    description:
      'Set your artist name and avatar from Profile. Use Guides to replay the current page or Account tour.',
    target: 'account.profile-guides',
    owner: 'account',
  },
  A4: {
    id: 'A4',
    ...PROFILE_FORM_STEP_COPY,
    owner: 'account',
  },
  A5: {
    id: 'A5',
    title: 'Review generation terms',
    description: 'Review the generation terms here.',
    target: 'account.terms',
    owner: 'account',
  },
  A6: {
    id: 'A6',
    title: 'Move between pages',
    description:
      'Use STUDIO to create tracks, WORKSPACE for drafts and catalog, DASHBOARD for earnings, and MARKET to listen or license.',
    target: 'app.navigation',
    owner: 'navigation',
  },
  F1: {
    id: 'F1',
    title: 'Choose a funding source',
    description: 'Welcome Credits and your Active Session are managed here. The active source is marked.',
    target: 'funding.compartments',
    owner: 'funding',
  },
  F2: {
    id: 'F2',
    title: 'Welcome Credits',
    description: 'Check the offer and your balance here. Claim or USE appears when it is available to your account.',
    target: 'funding.campaign',
    owner: 'funding',
  },
  F3: {
    id: 'F3',
    title: 'Top up with Card',
    description: 'Choose your network and pack amount. Your session activates automatically once funded.',
    target: 'funding.card-amount',
    owner: 'funding',
  },
  F4: {
    id: 'F4',
    title: 'Manage a USDC session',
    description: 'Set a spending limit and duration, then START SESSION when you are ready.',
    target: 'funding.usdc-setup',
    owner: 'funding',
    alternate: ['Check the remaining budget here. END SESSION closes this session.'],
  },
  F5: {
    id: 'F5',
    title: 'Choose the payment network',
    description: 'Choose the network before starting a USDC session.',
    target: 'funding.network-menu',
    owner: 'funding',
  },
};

export const ACCOUNT_FLOW_DEFS: Array<Omit<GuideFlow, 'steps'> & { stepIds: string[] }> = [
  {
    id: 'welcome',
    label: 'Account',
    version: 2,
    pages: ['studio', 'profile', 'dashboard', 'market', 'editor'],
    stepIds: ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'],
  },
  {
    id: 'funding',
    label: 'Credits and Session',
    version: 2,
    pages: ['studio', 'profile', 'dashboard', 'market', 'editor'],
    stepIds: ['F1', 'F2', 'F3', 'F4', 'F5'],
  },
];
