import { canonical } from '../address';
import type { Commit, ProjectSession, Take } from '../daw/types';
import type { Song, Stem } from '../schema';
import { resolveAccountStorageKey } from './account';
import { writeLru } from './quota';

export interface Project {
  song: Song;
  stems: Stem[];
  takes: Take[];
  commits: Commit[];
  session?: ProjectSession;
}

const MAX_CACHED_PROJECTS = 3;
const MAX_CACHED_WIPS = 5;

export function readProject(songId: string, address: string): Project | null {
  try {
    const unified = resolveAccountStorageKey(address) || canonical(address) || address;
    const canon = canonical(address) || address;
    const raw =
      localStorage.getItem(`project:${unified}:${songId}`) ??
      (canon !== unified ? localStorage.getItem(`project:${canon}:${songId}`) : null) ??
      (address !== unified && address !== canon ? localStorage.getItem(`project:${address}:${songId}`) : null);
    if (!raw) return null;
    const project = JSON.parse(raw) as Project;
    if (
      !(
        project.song?.id === songId &&
        Array.isArray(project.stems) &&
        Array.isArray(project.takes) &&
        Array.isArray(project.commits)
      )
    ) {
      return null;
    }
    if (project.session?.operations) {
      project.session.operations = project.session.operations.filter((op) => op.status !== 'error');
    }
    return project;
  } catch {
    return null;
  }
}

export function writeProject(project: Project, address: string): void {
  try {
    const unified = resolveAccountStorageKey(address) || canonical(address) || address;
    const canon = canonical(address) || address;
    const targetKey = `project:${unified}:${project.song.id}`;
    const sanitized: Project = project.session?.operations
      ? {
          ...project,
          session: {
            ...project.session,
            operations: project.session.operations.filter((op) => op.status !== 'error'),
          },
        }
      : project;
    writeLru('project:', targetKey, { ...sanitized, updatedAt: Date.now() }, MAX_CACHED_PROJECTS);
    if (canon !== unified) {
      localStorage.removeItem(`project:${canon}:${project.song.id}`);
    }
    if (address !== unified && address !== canon) {
      localStorage.removeItem(`project:${address}:${project.song.id}`);
    }
  } catch { /* Storage may be unavailable or full. */ }
}

export function readWip(songId: string): Record<string, unknown> | null {
  if (typeof window === 'undefined' || !songId) return null;
  try {
    const raw = localStorage.getItem(`wip:${songId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function writeWip(songId: string, snapshot: Record<string, unknown>): void {
  if (typeof window === 'undefined' || !songId) return;
  writeLru('wip:', `wip:${songId}`, snapshot, MAX_CACHED_WIPS);
}

export function clearWip(songId: string): void {
  if (typeof window === 'undefined' || !songId) return;
  try {
    localStorage.removeItem(`wip:${songId}`);
  } catch { }
}
