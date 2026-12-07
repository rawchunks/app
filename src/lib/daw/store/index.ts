import { create } from 'zustand';
import { onBackgroundStemsReady } from '../../api/editing';
import { bus } from '../../bus';
import { createDawDoc, MerkleDag } from '../doc';
import { dawEngine } from '../engine';
import { isMasterLocallyModified, type DAWState } from '../types';
import { createHistoryRuntime, createHistorySlice } from './history';
import { createProjectSlice } from './project';
import { createRemoteSlice, createWatcherRegistry } from './remote';
import {
  createDefaultSectionEdit,
  createSectionsSlice,
  trimSectionEditsForRange,
} from './sections';
import { createSynthsSlice, DEFAULT_SEQUENCER_VOICES } from './synths';
import { createTakesSlice } from './takes';
import {
  createTracksSlice,
  ensureInstrumentTrackOnCommit,
  findInstrumentTrack,
  hasInstrumentContent,
  type InstrumentTrackKind,
} from './tracks';
import { createTransportSlice } from './transport';
import { createUiSlice } from './ui';
import { createWipSlice } from './wip';

export {
  DEFAULT_SEQUENCER_VOICES,
  createDefaultSectionEdit,
  ensureInstrumentTrackOnCommit,
  findInstrumentTrack,
  hasInstrumentContent,
  isMasterLocallyModified,
  trimSectionEditsForRange,
};
export type { DAWState, InstrumentTrackKind };

const historyRuntime = createHistoryRuntime();
const watcherRegistry = createWatcherRegistry();
export const dawDoc = createDawDoc();
export const merkleDag = new MerkleDag();

let busBound = false;
let unbindBusHandlers: (() => void) | null = null;

/**
 * Idempotently binds cross-tab logout/account-switch resets and background stem sync listeners.
 * Invoked lazily on editor mount or project initialization (zero eager boot-time side effects).
 */
export function bindDawBus(): () => void {
  if (busBound && unbindBusHandlers) {
    return unbindBusHandlers;
  }
  busBound = true;
  const unsubLogout = bus.onRemoteLogout(() => {
    useDawStore.getState().resetDaw();
  });
  const unsubSwitch = bus.onRemoteAccountSwitch(() => {
    useDawStore.getState().resetDaw();
  });
  const unsubSession = bus.onSessionReset(() => {
    useDawStore.getState().resetDaw();
  });
  const unsubStems = onBackgroundStemsReady((songId, stems) => {
    if (useDawStore.getState().songId === songId && stems.length > 0) {
      useDawStore.getState().syncStems(stems);
    }
  });
  unbindBusHandlers = () => {
    unsubLogout();
    unsubSwitch();
    unsubSession();
    unsubStems();
    busBound = false;
    unbindBusHandlers = null;
  };
  return unbindBusHandlers;
}

export function getActiveStemWatcherCount(): number {
  return watcherRegistry.size();
}

export const useDawStore = create<DAWState>((set, get, api) => ({
  ...createTransportSlice(set, get, api),
  ...createUiSlice(set, get, api),
  ...createSectionsSlice(set, get, api),
  ...createHistorySlice(historyRuntime)(set, get, api),
  ...createSynthsSlice(set, get, api),
  ...createTracksSlice(set, get, api),
  ...createTakesSlice(historyRuntime)(set, get, api),
  ...createRemoteSlice(historyRuntime, watcherRegistry)(set, get, api),
  ...createWipSlice(historyRuntime)(set, get, api),
  ...createProjectSlice(historyRuntime, watcherRegistry, () => {
    bindDawBus();
  })(set, get, api),
}));

// Dependency inversion: inject narrow Session adapter into dawEngine once here so engine/* NEVER imports store/*
dawEngine.connectSession({
  getState: () => {
    const state = useDawStore.getState();
    return {
      tracks: state.tracks,
      takes: state.takes,
      duration: state.duration,
      bpm: state.bpm,
      originals: state.originals,
      sectionEdits: state.sectionEdits,
      selectedTrackId: state.selectedTrackId,
      masterEq: state.masterEq,
      automationLanes: state.automationLanes,
    };
  },
  setPlaying: (playing) => {
    useDawStore.getState().setPlaying(playing);
  },
  setAuditionId: (id) => {
    useDawStore.setState({ auditionId: id });
  },
  setSequencerStep: (trackId, step) => {
    useDawStore.getState().setSequencerStep(trackId, step);
  },
});
