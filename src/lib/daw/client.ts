import { api } from '../api/client';
import { sanitizeUiError } from '../api/errors';
import { UnpaidError } from '../api/stream';
import type { ScoreBeat, ScoreChord, ScoreSection, ScoreWord, SongScore } from './types';

function toNumber(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeSection(raw: Record<string, unknown>, index: number, fallbackEnd: number): ScoreSection | null {
  const startSec = toNumber(raw.startSec ?? raw.start ?? raw.start_sec ?? raw.t0, NaN);
  const endSec = toNumber(raw.endSec ?? raw.end ?? raw.end_sec ?? raw.t1, fallbackEnd);
  if (!Number.isFinite(startSec) || !(endSec > startSec)) return null;
  const label = String(raw.label ?? raw.name ?? raw.section ?? `Section ${index + 1}`).trim() || `Section ${index + 1}`;
  return {
    id: String(raw.id ?? `sec-${index + 1}`),
    label,
    startSec,
    endSec,
    ...(typeof raw.color === 'string' ? { color: raw.color } : {}),
  };
}

function normalizeChord(raw: Record<string, unknown>, fallbackEnd: number): ScoreChord | null {
  const chord = String(raw.chord ?? raw.symbol ?? raw.label ?? raw.name ?? '').trim();
  const startSec = toNumber(raw.startSec ?? raw.start ?? raw.start_sec ?? raw.t, NaN);
  const endSec = toNumber(raw.endSec ?? raw.end ?? raw.end_sec, fallbackEnd);
  if (!chord || !Number.isFinite(startSec) || !(endSec > startSec)) return null;
  const confidence = raw.confidence !== undefined ? toNumber(raw.confidence, 1) : undefined;
  return {
    chord,
    startSec,
    endSec,
    ...(confidence !== undefined ? { confidence } : {}),
  };
}

function normalizeBeat(raw: Record<string, unknown>, index: number, beatsPerBar: number): ScoreBeat | null {
  const timeSec = toNumber(raw.timeSec ?? raw.t ?? raw.time ?? raw.start, NaN);
  if (!Number.isFinite(timeSec)) return null;
  const bar = Math.max(1, Math.round(toNumber(raw.bar, Math.floor(index / beatsPerBar) + 1)));
  const beat = Math.max(1, Math.round(toNumber(raw.beat ?? raw.beatInBar, (index % beatsPerBar) + 1)));
  return {
    timeSec,
    bar,
    beat,
    downbeat: Boolean(raw.downbeat ?? beat === 1),
  };
}

function normalizeWord(raw: Record<string, unknown>): ScoreWord | null {
  const text = String(raw.text ?? raw.word ?? '').trim();
  const startSec = toNumber(raw.startSec ?? raw.start ?? raw.start_sec, NaN);
  const endSec = toNumber(raw.endSec ?? raw.end ?? raw.end_sec, NaN);
  if (!text || !Number.isFinite(startSec) || !Number.isFinite(endSec)) return null;
  const confidence = raw.confidence !== undefined ? toNumber(raw.confidence, 1) : undefined;
  return {
    text,
    startSec,
    endSec: Math.max(startSec, endSec),
    ...(confidence !== undefined ? { confidence } : {}),
  };
}

const DEFAULT_SECTION_NAMES = ['Intro', 'Verse 1', 'Chorus', 'Verse 2', 'Bridge', 'Outro'] as const;

export function normalizeSongScore(raw: unknown, fallbackSongId = ''): SongScore {
  const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rhythm = (data.rhythm && typeof data.rhythm === 'object' ? data.rhythm : data) as Record<string, unknown>;
  const alignment = (data.alignment && typeof data.alignment === 'object' ? data.alignment : {}) as Record<string, unknown>;

  const bpm = Math.max(30, Math.min(300, toNumber(rhythm.bpm ?? data.bpm, 120)));
  const meterNum = Math.max(2, Math.min(12, Math.round(toNumber(rhythm.meter ?? (Array.isArray(data.timeSignature) ? data.timeSignature[0] : 4), 4))));
  const meterDen = Array.isArray(data.timeSignature) ? Math.max(2, Math.round(toNumber(data.timeSignature[1], 4))) : 4;
  const durationSec = Math.max(1, toNumber(rhythm.durationSec ?? data.durationSec ?? data.duration, 60));
  const key = String(rhythm.keyScale ?? data.keyScale ?? data.key ?? 'C minor').trim() || 'C minor';

  const rawSections = Array.isArray(data.sections)
    ? data.sections
    : Array.isArray(rhythm.sections)
      ? rhythm.sections
      : null;

  let sections: ScoreSection[] = [];
  if (rawSections && rawSections.length > 0) {
    sections = rawSections
      .map((item, idx) => {
        if (!item || typeof item !== 'object') return null;
        const nextItem = rawSections[idx + 1] as Record<string, unknown> | undefined;
        const nextStart = nextItem ? toNumber(nextItem.startSec ?? nextItem.start ?? nextItem.start_sec, durationSec) : durationSec;
        return normalizeSection(item as Record<string, unknown>, idx, nextStart);
      })
      .filter((s): s is ScoreSection => Boolean(s));
  } else if (Array.isArray(rhythm.segments) && rhythm.segments.length > 0) {
    const boundaries = (rhythm.segments as unknown[])
      .map((v) => toNumber(v, NaN))
      .filter((v) => Number.isFinite(v) && v >= 0 && v <= durationSec)
      .sort((a, b) => a - b);
    if (boundaries.length === 0 || boundaries[0] > 0.5) boundaries.unshift(0);
    if (boundaries[boundaries.length - 1] < durationSec - 0.5) boundaries.push(durationSec);
    for (let i = 0; i < boundaries.length - 1; i++) {
      const startSec = boundaries[i];
      const endSec = boundaries[i + 1];
      if (endSec > startSec + 0.5) {
        sections.push({
          id: `sec-${i + 1}`,
          label: DEFAULT_SECTION_NAMES[i % DEFAULT_SECTION_NAMES.length],
          startSec,
          endSec,
        });
      }
    }
  }

  const rawChords = Array.isArray(data.chords)
    ? data.chords
    : Array.isArray(rhythm.chords)
      ? rhythm.chords
      : [];
  const chords: ScoreChord[] = rawChords
    .map((item, idx) => {
      if (!item || typeof item !== 'object') return null;
      const nextItem = rawChords[idx + 1] as Record<string, unknown> | undefined;
      const nextStart = nextItem ? toNumber(nextItem.startSec ?? nextItem.start ?? nextItem.start_sec, durationSec) : durationSec;
      return normalizeChord(item as Record<string, unknown>, nextStart);
    })
    .filter((c): c is ScoreChord => Boolean(c));

  const rawBeats = Array.isArray(rhythm.beats) ? rhythm.beats : Array.isArray(data.beats) ? data.beats : [];
  const beats: ScoreBeat[] = rawBeats
    .map((item, idx) => (item && typeof item === 'object' ? normalizeBeat(item as Record<string, unknown>, idx, meterNum) : null))
    .filter((b): b is ScoreBeat => Boolean(b));

  const rawWords = Array.isArray(data.words)
    ? data.words
    : Array.isArray(alignment.words)
      ? alignment.words
      : [];
  const words: ScoreWord[] = rawWords
    .map((item) => (item && typeof item === 'object' ? normalizeWord(item as Record<string, unknown>) : null))
    .filter((w): w is ScoreWord => Boolean(w));

  return {
    songId: String(data.songId ?? fallbackSongId),
    bpm,
    key,
    timeSignature: [meterNum, meterDen],
    durationSec,
    sections,
    chords,
    beats,
    words,
  };
}

export async function fetchSongScore(songId: string, signal?: AbortSignal): Promise<SongScore> {
  const raw = await api.json<unknown>(
    `/api/editing/analysis/${encodeURIComponent(songId)}`,
    { method: 'GET', ...(signal ? { signal } : {}) },
    'Failed to fetch song analysis',
  );
  return normalizeSongScore(raw, songId);
}

export interface AssistantTurnRequest {
  songId?: string;
  prompt: string;
  bpm?: number;
  key?: string;
  keyScale?: string;
  timeSignature?: string;
  playhead?: number;
  selection?: { start: number; end: number; trackId?: string } | null;
  tracks?: Array<Record<string, unknown>>;
  activeDevices?: Array<Record<string, unknown>>;
  meterSnapshot?: Record<string, unknown>;
  targetLufs?: number;
  stream?: boolean;
}

export interface AssistantTurnResult {
  summary: string;
  branch?: string;
  lufsDelta?: number;
  operations: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface RoomTicket {
  ticket: string;
  songId: string;
  userAddress: string;
  role: 'owner' | 'editor' | 'viewer';
  expiresAt: number;
  endpoints: {
    sse: string;
    ws: string;
    updates: string;
    presence: string;
  };
}

export interface RoomPresenceItem {
  userAddress: string;
  clientId: string;
  role: 'owner' | 'editor' | 'viewer';
  displayName?: string;
  color?: string;
  cursorSec?: number;
  trackId?: string | null;
  selection?: { start: number; end: number } | null;
  playing?: boolean;
  bpm?: number;
  updatedAt: number;
}

export interface RoomUpdateItem {
  seq: number;
  songId: string;
  userAddress: string;
  clientId: string;
  updateB64: string;
  version?: string;
  origin?: string;
  ts: number;
}

export const editingClient = {
  analysis: fetchSongScore,

  dagBranches: (songId: string, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      `/api/editing/dag/${encodeURIComponent(songId)}/branches`,
      { method: 'GET', ...(signal ? { signal } : {}) },
      'Failed to list DAG branches',
    ),

  dagCreateBranch: (songId: string, body: Record<string, unknown>, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      `/api/editing/dag/${encodeURIComponent(songId)}/branches`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
      'Failed to create DAG branch',
    ),

  dagSwitchBranch: (songId: string, body: Record<string, unknown>, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      `/api/editing/dag/${encodeURIComponent(songId)}/branches/switch`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
      'Failed to switch DAG branch',
    ),

  dagMergeBranch: (songId: string, body: Record<string, unknown>, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      `/api/editing/dag/${encodeURIComponent(songId)}/branches/merge`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
      'Failed to merge DAG branch',
    ),

  dagSnapshots: (songId: string, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      `/api/editing/dag/${encodeURIComponent(songId)}/snapshots`,
      { method: 'GET', ...(signal ? { signal } : {}) },
      'Failed to list DAG snapshots',
    ),

  dagSnapshot: (songId: string, body: Record<string, unknown>, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      `/api/editing/dag/${encodeURIComponent(songId)}/snapshots`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
      'Failed to commit DAG snapshot',
    ),

  dagRevertLast: (songId: string, body: { branchId?: string; branchName?: string } = {}, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      `/api/editing/dag/${encodeURIComponent(songId)}/revert/last`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
      'Failed to revert last change',
    ),

  dagRevertAll: (songId: string, body: { branchId?: string; branchName?: string } = {}, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      `/api/editing/dag/${encodeURIComponent(songId)}/revert/all`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
      'Failed to revert all changes',
    ),

  dagGetLanes: (songId: string, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      `/api/editing/dag/${encodeURIComponent(songId)}/lanes`,
      { method: 'GET', ...(signal ? { signal } : {}) },
      'Failed to load DAG lanes',
    ),

  dagSaveLanes: (songId: string, body: Record<string, unknown>, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      `/api/editing/dag/${encodeURIComponent(songId)}/lanes`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
      'Failed to save DAG lanes',
    ),

  alignLag: (body: Record<string, unknown>, signal?: AbortSignal) =>
    api.json<{
      lagMs: number;
      lagSamples: number;
      sampleRate: number;
      correlation: number;
      confidence: number;
      appliedShiftSec: number;
      alignedAudioUrl?: string;
    }>(
      '/api/editing/align/lag',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
      'Vocal/layer lag alignment failed',
    ),

  alignGrid: (body: Record<string, unknown>, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      '/api/editing/align/grid',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
      'Beat-grid alignment failed',
    ),

  transcribe: (body: Record<string, unknown>, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      '/api/editing/transcribe',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
      'Transcription failed',
    ),

  cancel: (jobId: string, signal?: AbortSignal) =>
    api.json<{ cancelled: boolean; jobId: string; status: string }>(
      `/api/editing/cancel/${encodeURIComponent(jobId)}`,
      { method: 'POST', ...(signal ? { signal } : {}) },
      'Task cancellation failed',
    ),
};

export const assistantClient = {
  prompts: (roles: string[] = [], lufs?: number, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (roles.length > 0) query.set('roles', roles.join(','));
    if (lufs !== undefined && Number.isFinite(lufs)) query.set('lufs', String(lufs));
    const qs = query.toString();
    return api.json<{ prompts: string[] }>(
      `/api/editor/prompts${qs ? `?${qs}` : ''}`,
      { method: 'GET', ...(signal ? { signal } : {}) },
      'Failed to load producer prompts',
    );
  },

  turn: async (
    payload: AssistantTurnRequest,
    options?: { signal?: AbortSignal; onEvent?: (event: Record<string, unknown>) => void },
  ): Promise<AssistantTurnResult> => {
    if (!options?.onEvent) {
      const res = await api.fetch('/api/editor/assistant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, stream: false }),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const data = await res.json().catch((err) => {
        console.warn('[daw-client] Failed to parse mix assistant response JSON:', err);
        return {};
      });
      if (res.status === 402) {
        throw new UnpaidError((data as { error?: string }).error || 'Payment required');
      }
      if (!res.ok) {
        throw new Error((data as { error?: string }).error || 'Mix assistant request failed');
      }
      return data as AssistantTurnResult;
    }

    const res = await api.fetch('/api/editor/assistant', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/x-ndjson',
      },
      body: JSON.stringify({ ...payload, stream: true }),
      ...(options?.signal ? { signal: options.signal } : {}),
    });

    if (res.status === 402) {
      const err = await res.json().catch((parseErr) => {
        console.warn('[daw-client] Failed to parse 402 stream error JSON:', parseErr);
        return {};
      });
      throw new UnpaidError((err as { error?: string }).error || 'Payment required');
    }

    if (!res.ok) {
      const err = await res.json().catch((parseErr) => {
        console.warn('[daw-client] Failed to parse mix assistant stream error JSON:', parseErr);
        return {};
      });
      throw new Error((err as { error?: string }).error || 'Mix assistant stream failed');
    }

    const reader = res.body?.getReader();
    if (!reader) {
      return (await res.json()) as AssistantTurnResult;
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let finalResult: AssistantTurnResult = { summary: '', operations: [] };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          options.onEvent(parsed);
          if (parsed.type === 'done' || parsed.type === 'result') {
            finalResult = (parsed.result ?? parsed) as AssistantTurnResult;
          }
        } catch (err) {
          console.warn('[daw-client] Skipping unreadable mix assistant stream line:', err);
        }
      }
    }

    return finalResult;
  },
};

export const mixClient = {
  targets: (signal?: AbortSignal) =>
    api.json<{ targets: Array<Record<string, unknown>>; bands: Array<Record<string, unknown>> }>(
      '/api/mix/targets',
      { method: 'GET', ...(signal ? { signal } : {}) },
      'Failed to load mix targets',
    ),

  analyze: (payload: Record<string, unknown>, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      '/api/mix/analyze',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {}),
      },
      'Mix analysis failed',
    ),

  match: (payload: Record<string, unknown>, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      '/api/mix/match',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {}),
      },
      'Reference match failed',
    ),

  master: (payload: Record<string, unknown>, signal?: AbortSignal) =>
    api.json<Record<string, unknown>>(
      '/api/mix/master',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {}),
      },
      'Mastering calculation failed',
    ),
};

export interface UserSuggestion {
  evmAddress: string;
  svmAddress: string;
  nickname: string | null;
  avatar: string | null;
}

export const roomsClient = {
  searchUsers: (query: string, limit = 5, signal?: AbortSignal) =>
    api.json<UserSuggestion[]>(
      `/api/users?q=${encodeURIComponent(query)}&limit=${encodeURIComponent(String(limit))}`,
      { method: 'GET', ...(signal ? { signal } : {}) },
      'Failed to search users',
    ),

  ticket: (songId: string, signal?: AbortSignal) =>
    api.json<RoomTicket>(
      `/api/rooms/${encodeURIComponent(songId)}/ticket`,
      { method: 'POST', ...(signal ? { signal } : {}) },
      'Failed to create room ticket',
    ),

  listMembers: (songId: string, signal?: AbortSignal) =>
    api.json<{
      songId: string;
      role?: 'owner' | 'editor' | 'viewer';
      members: Array<Record<string, unknown>>;
      activePresence: RoomPresenceItem[];
      connectedPeers: number;
    }>(
      `/api/rooms/${encodeURIComponent(songId)}/members`,
      { method: 'GET', ...(signal ? { signal } : {}) },
      'Failed to list room members',
    ),

  addMember: (songId: string, userAddress: string, role: 'editor' | 'viewer') =>
    api.json<Record<string, unknown>>(
      `/api/rooms/${encodeURIComponent(songId)}/members`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userAddress, role }),
      },
      'Failed to add room member',
    ),

  removeMember: (songId: string, address: string) =>
    api.json<Record<string, unknown>>(
      `/api/rooms/${encodeURIComponent(songId)}/members/${encodeURIComponent(address)}`,
      { method: 'DELETE' },
      'Failed to remove room member',
    ),

  pushUpdates: (
    songId: string,
    payload: { updateB64: string; clientId?: string; version?: string; origin?: string },
  ) =>
    api.json<{ accepted: boolean; seq: number; ts: number; peers: number }>(
      `/api/rooms/${encodeURIComponent(songId)}/updates`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      'Failed to push room updates',
    ),

  pullUpdates: (songId: string, since = 0) =>
    api.json<{ songId: string; since: number; updates: RoomUpdateItem[] }>(
      `/api/rooms/${encodeURIComponent(songId)}/updates?since=${encodeURIComponent(String(since))}`,
      { method: 'GET' },
      'Failed to pull room updates',
    ),

  pushPresence: (
    songId: string,
    payload: {
      clientId?: string;
      displayName?: string;
      color?: string;
      cursorSec?: number;
      trackId?: string | null;
      selection?: { start: number; end: number } | null;
      playing?: boolean;
      bpm?: number;
    },
  ) =>
    api.json<{ presence: RoomPresenceItem; peers: number }>(
      `/api/rooms/${encodeURIComponent(songId)}/presence`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      'Failed to update presence',
    ),

  getPresence: (songId: string) =>
    api.json<{ songId: string; presence: RoomPresenceItem[]; connectedPeers: number }>(
      `/api/rooms/${encodeURIComponent(songId)}/presence`,
      { method: 'GET' },
      'Failed to load room presence',
    ),
};

export const storageClient = {
  checkChunks: (hashes: string[]) =>
    api.json<{
      existing: Record<string, { exists: boolean; size?: number; etag?: string; url?: string }>;
      missing: string[];
    }>(
      '/api/storage/chunks/check',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes }),
      },
      'Failed to check storage chunks',
    ),

  putChunk: (hash: string, bytes: Uint8Array, contentType = 'application/octet-stream') =>
    api.json<Record<string, unknown>>(
      `/api/storage/chunks/${encodeURIComponent(hash)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        body: bytes as unknown as BodyInit,
      },
      'Failed to upload audio chunk',
    ),

  chunkUrl: (hash: string) => `${api.baseUrl}/api/storage/chunks/${encodeURIComponent(hash)}`,
};

export const ipfsClient = {
  pinJson: (content: Record<string, unknown>, name?: string) =>
    api.json<{ cid: string; url?: string }>(
      '/api/ipfs/json',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, ...(name ? { name } : {}) }),
      },
      'Failed to pin JSON metadata',
    ),

  pinFile: (dataBase64: string, filename: string, contentType?: string) =>
    api.json<{ cid: string; url?: string }>(
      '/api/ipfs/file',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataBase64, filename, ...(contentType ? { contentType } : {}) }),
      },
      'Failed to pin file',
    ),

  getCid: (cid: string) =>
    api.json<Record<string, unknown>>(
      `/api/ipfs/${encodeURIComponent(cid)}`,
      { method: 'GET' },
      'Failed to resolve IPFS CID',
    ),
};

export interface CompanionRequest {
  songId: string;
  audioBase64?: string;
  mimeType?: string;
  prompt?: string;
  sessionDurationSec: number;
  selectedTrackId?: string;
  playheadSec?: number;
  selection?: { start: number; end: number } | null;
  snapshot?: Record<string, unknown>;
}

export interface CompanionResponse {
  reply: string;
  branchId?: string;
  actions?: Array<Record<string, unknown>>;
  proposedDiff?: Record<string, unknown>;
  audioBase64?: string;
  mimeType?: string;
}

export async function runCompanionTurn(
  payload: CompanionRequest,
  opts?: { userAddress?: string; signal?: AbortSignal },
): Promise<CompanionResponse> {
  const res = await api.fetch('/api/editor/companion', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(opts?.userAddress ? { userAddress: opts.userAddress } : {}),
    ...(opts?.signal ? { signal: opts.signal } : {}),
    body: JSON.stringify(payload),
  });
  let data: Record<string, unknown> | null = null;
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch (err) {
    console.warn('[daw-client] unreadable companion response JSON:', err);
  }
  if (res.status === 402) {
    throw new UnpaidError(sanitizeUiError(data?.error, 'Payment required'));
  }
  if (!res.ok || !data) {
    throw new Error(sanitizeUiError(data?.error, 'Could not complete voice companion turn.'));
  }
  return data as unknown as CompanionResponse;
}
