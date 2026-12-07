export type GuideOwnerId =
  | 'account'
  | 'funding'
  | 'funding-panel'
  | 'license'
  | 'network'
  | 'navigation'
  | 'studio'
  | 'workspace'
  | 'dashboard'
  | 'market'
  | 'card'
  | 'profile'
  | 'editor'
  | 'board'
  | 'waveform'
  | 'ai'
  | 'toolbox'
  | 'keys'
  | 'drums'
  | 'code'
  | 'sample'
  | 'fx'
  | 'mixer';

export type GuidePageId = 'studio' | 'profile' | 'dashboard' | 'market' | 'editor';

export type GuideFlowId =
  | 'welcome'
  | 'studio'
  | 'profile'
  | 'dashboard'
  | 'market'
  | 'editor'
  | 'funding'
  | 'studio-vibe'
  | 'studio-settings'
  | 'studio-lyrics'
  | 'studio-voice'
  | 'studio-release-details'
  | 'catalog'
  | 'editor-selection'
  | 'editor-ai'
  | 'editor-takes'
  | 'editor-keys'
  | 'editor-drums'
  | 'editor-code'
  | 'editor-samples'
  | 'editor-effects'
  | 'editor-history';

export interface GuideStep {
  id: string;
  title: string;
  description: string;
  target: string;
  owner: GuideOwnerId;
  alternate?: string[];
}

export interface GuideFlow {
  id: GuideFlowId;
  label: string;
  version: number;
  pages: GuidePageId[];
  steps: GuideStep[];
}

export interface Preparation {
  target?: string;
  focus?: string;
  entity?: string;
  title?: string;
  description?: string;
  unavailable?: string;
  rect?: () => DOMRect | null;
  retry?: () => boolean;
  leave?: (next?: GuideStep) => void;
  canLeave?: (next?: GuideStep) => boolean;
}

export interface GuideEntry {
  step: GuideStep;
  signal: AbortSignal;
  bind: (key: string, value: string | undefined) => string | undefined;
}

export interface GuideOwner {
  id: GuideOwnerId;
  scope: string;
  handles: (step: GuideStep) => boolean;
  prepare: (entry: GuideEntry) => Preparation | void;
}
