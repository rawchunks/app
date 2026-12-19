import { api } from '../api/client';
import { readNdjson, UnpaidError } from '../api/stream';
import { writeCachedVideoBundle } from './cache';
import type {
  Asset,
  BBox,
  Bible,
  Bundle,
  EditKind,
  Event,
  Master,
  Quality,
  Shot,
  SketchMode,
  Wip,
} from './types';

async function readJson<T>(res: Response, fallback: string): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (res.status === 402) {
    throw new UnpaidError(typeof data?.error === 'string' && data.error ? data.error : 'Payment required');
  }
  if (!res.ok) {
    throw new Error(typeof data?.error === 'string' && data.error ? data.error : fallback);
  }
  return data as T;
}

async function sendJson<T>(
  path: string,
  method: 'POST' | 'PATCH',
  body: unknown,
  fallback: string,
): Promise<T> {
  const res = await api.fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return readJson<T>(res, fallback);
}

async function postStream(
  path: string,
  body: unknown,
  onEvent: (ev: Event) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await api.fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  await readNdjson(res, onEvent, signal);
}

export async function loadProject(songId: string): Promise<Bundle> {
  const res = await api.fetch(`/api/video/wip/${encodeURIComponent(songId)}`, { method: 'GET' });
  const bundle = await readJson<Bundle>(res, 'Could not load video project');
  writeCachedVideoBundle(songId, bundle.score, bundle.wip);
  return bundle;
}

export async function runConcepts(
  params: { songId: string; instruction?: string; quality?: Quality; style?: string; styles?: string[] },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal,
): Promise<void> {
  return postStream('/api/video/concepts', params, onEvent, signal);
}

export async function runConceptsAll(
  params: { songId: string; instruction?: string; quality?: Quality; style?: string; styles?: string[] },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal,
): Promise<void> {
  return postStream('/api/video/concepts/all', params, onEvent, signal);
}

export async function runConceptSingle(
  params: { songId: string; conceptId: string; instruction: string; style?: string },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal,
): Promise<void> {
  return postStream('/api/video/concepts/single', params, onEvent, signal);
}

export async function approveConcept(songId: string, conceptId: string): Promise<Wip> {
  const data = await sendJson<{ wip: Wip }>(
    '/api/video/concepts/approve',
    'POST',
    { songId, conceptId },
    'Could not approve concept',
  );
  return data.wip;
}

export async function runStoryboard(
  params: { songId: string; instruction?: string; sectionId?: string; shotId?: string; quality?: Quality; style?: string },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal,
): Promise<void> {
  return postStream('/api/video/storyboard', params, onEvent, signal);
}

export async function updateBible(
  songId: string,
  patch: Partial<Omit<Bible, 'assets'>> & { quality?: Quality; style?: string; styles?: string[] },
): Promise<Wip> {
  const data = await sendJson<{ wip: Wip }>(
    '/api/video/bible',
    'PATCH',
    { songId, ...patch },
    'Could not update visual style',
  );
  return data.wip;
}

export async function updateShot(
  songId: string,
  shotId: string,
  patch: Partial<
    Pick<
      Shot,
      | 'prompt'
      | 'camera'
      | 'motion'
      | 'lipSync'
      | 'vocalCue'
      | 'continuity'
      | 'audioTrack'
      | 'mode'
      | 'transition'
      | 'accent'
      | 'startFramePrompt'
      | 'endFramePrompt'
      | 'assetIds'
      | 'approved'
      | 'activeTakeId'
      | 'trimInSec'
      | 'syncNudgeMs'
    >
  > & {
    splitAtSec?: number;
    mergeWithNext?: boolean;
    delete?: boolean;
  },
): Promise<Wip> {
  const data = await sendJson<{ wip: Wip }>(
    '/api/video/shot',
    'PATCH',
    { songId, shotId, ...patch },
    'Could not update shot',
  );
  return data.wip;
}

export async function requestFrame(
  songId: string,
  body: {
    target: 'start' | 'end' | 'asset';
    shotId?: string;
    assetId?: string;
    label?: string;
    role?: Asset['role'];
    prompt: string;
    edit?: boolean;
    imageSize?: '1K' | '2K';
    bboxes?: BBox[];
  },
): Promise<Wip> {
  const data = await sendJson<{ wip: Wip }>(
    '/api/video/sketch/frame',
    'POST',
    { songId, ...body },
    'Could not generate frame',
  );
  return data.wip;
}

export async function uploadImage(
  songId: string,
  file: File,
  opts: { target: 'asset' | 'start' | 'end'; shotId?: string; label?: string; role?: Asset['role'] },
): Promise<Wip> {
  const qs = new URLSearchParams({ songId, target: opts.target });
  if (opts.shotId) qs.set('shotId', opts.shotId);
  if (opts.label) qs.set('label', opts.label);
  if (opts.role) qs.set('role', opts.role);

  const form = new FormData();
  form.append('file', file);

  const res = await api.fetch(`/api/video/upload?${qs.toString()}`, {
    method: 'POST',
    body: form,
  });
  const data = await readJson<{ wip: Wip }>(res, 'Could not upload image');
  return data.wip;
}

export async function removeAsset(songId: string, assetId: string): Promise<Wip> {
  const res = await api.fetch(
    `/api/video/asset/${encodeURIComponent(songId)}/${encodeURIComponent(assetId)}`,
    { method: 'DELETE' },
  );
  const data = await readJson<{ wip: Wip }>(res, 'Could not remove reference');
  return data.wip;
}

export async function runSketch(
  songId: string,
  params: { mode?: SketchMode; sectionId?: string; shotIds?: string[]; onlyUnsketched?: boolean },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal,
): Promise<void> {
  return postStream('/api/video/sketch', { songId, ...params }, onEvent, signal);
}

export async function runRender(
  songId: string,
  params: { quality?: Quality; sectionId?: string; shotId?: string; onlyUnrendered?: boolean },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal,
): Promise<void> {
  return postStream('/api/video/render', { songId, ...params }, onEvent, signal);
}

export async function editClip(
  songId: string,
  shotId: string,
  instruction: string,
  opts?: { quality?: Quality; editKind?: EditKind; startTime?: number; endTime?: number },
): Promise<Wip> {
  const data = await sendJson<{ wip: Wip }>(
    '/api/video/edit',
    'POST',
    {
      songId,
      shotId,
      instruction,
      quality: opts?.quality,
      editKind: opts?.editKind,
      startTime: opts?.startTime,
      endTime: opts?.endTime,
    },
    'Could not edit clip',
  );
  return data.wip;
}

export async function runAssemble(
  songId: string,
  params: { useProducer?: boolean; instruction?: string; upscale?: Master; saveAfter?: boolean },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal,
): Promise<void> {
  return postStream('/api/video/assemble', { songId, ...params }, onEvent, signal);
}

export async function runUpscale(
  songId: string,
  params: { target: '1080p' | '4k'; saveAfter?: boolean },
  onEvent: (ev: Event) => void,
  signal?: AbortSignal,
): Promise<void> {
  return postStream('/api/video/upscale', { songId, ...params }, onEvent, signal);
}

export async function attachJobStream(
  songId: string,
  onEvent: (ev: Event) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await api.fetch(`/api/video/stream/${encodeURIComponent(songId)}`, {
    method: 'GET',
    signal,
  });
  await readNdjson(res, onEvent, signal);
}

export async function cancelRender(songId: string, jobId?: string): Promise<Wip | null> {
  const data = await sendJson<{ wip: Wip | null }>(
    '/api/video/cancel',
    'POST',
    jobId ? { songId, jobId } : { songId },
    'Could not cancel operation',
  );
  return data.wip;
}

export async function saveVideo(songId: string): Promise<{ video: string; wip: Wip }> {
  return sendJson<{ video: string; wip: Wip }>(
    '/api/video/save',
    'POST',
    { songId },
    'Could not save video',
  );
}

export async function discardProject(songId: string): Promise<Wip> {
  const res = await api.fetch(`/api/video/wip/${encodeURIComponent(songId)}`, { method: 'DELETE' });
  const data = await readJson<{ wip: Wip }>(res, 'Could not discard project');
  return data.wip;
}
