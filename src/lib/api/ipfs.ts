/**
 * IPFS metadata storage utility for song minting and licensing.
 * Reads use the dedicated Pinata gateway directly (non-sensitive, zero added latency);
 * writes pin via the authenticated backend `/api/ipfs/json` route so the Pinata JWT stays server-side.
 */
import { api } from './client';

const rawGateway = (
  (typeof import.meta !== 'undefined' && import.meta.env?.VITE_PINATA_GATEWAY) || ''
).trim().replace(/\/+$/, '');
const PINATA_GATEWAY_BASE = rawGateway
  ? (/^https?:\/\//i.test(rawGateway) ? rawGateway : `https://${rawGateway}`)
  : '';

interface PinMetadata {
  name?: string;
  keyvalues?: Record<string, string>;
}

interface PinJsonResponse {
  cid: string;
}

async function uploadJSON<T extends object>(
  data: T,
  metadata?: PinMetadata,
): Promise<string> {
  const result = await api.json<PinJsonResponse>(
    '/api/ipfs/json',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: data,
        ...(metadata?.name ? { name: metadata.name } : {}),
        ...(metadata?.keyvalues ? { keyvalues: metadata.keyvalues } : {}),
      }),
    },
    'IPFS JSON upload failed',
  );
  if (!result?.cid) {
    throw new Error('IPFS JSON upload failed: missing CID');
  }
  return result.cid;
}

export function getIpfsUrl(cid: string): string {
  const cleanCid = cid.trim();
  if (!PINATA_GATEWAY_BASE) {
    throw new Error('VITE_PINATA_GATEWAY is required');
  }
  return `${PINATA_GATEWAY_BASE}/ipfs/${encodeURIComponent(cleanCid)}`;
}

export async function fetchFromIpfs<T = unknown>(cid: string): Promise<T> {
  const response = await fetch(getIpfsUrl(cid));
  if (!response.ok) {
    throw new Error(`Failed to fetch from IPFS: ${response.statusText}`);
  }
  return response.json();
}

export async function uploadSongMetadata(metadata: object, title: string): Promise<string> {
  return uploadJSON(metadata, {
    name: `${title}-metadata`,
    keyvalues: {
      type: 'song-metadata',
      title,
    },
  });
}
