/**
 * IPFS metadata storage utility for song minting and licensing.
 */

const env = ((import.meta as any).env ?? {}) as Record<string, string | undefined>;
const PINATA_GATEWAY = env.VITE_PINATA_GATEWAY;
const PINATA_JWT = env.VITE_PINATA_JWT;

interface PinataUploadResponse {
  IpfsHash: string;
  PinSize: number;
  Timestamp: string;
}

interface PinataMetadata {
  name?: string;
  keyvalues?: Record<string, string>;
}

async function uploadJSON<T extends object>(
  data: T,
  metadata?: PinataMetadata,
): Promise<string> {
  const response = await fetch('https://api.pinata.cloud/pinning/pinJSONToIPFS', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${PINATA_JWT}`,
    },
    body: JSON.stringify({
      pinataContent: data,
      pinataMetadata: metadata,
      pinataOptions: { cidVersion: 1 },
    }),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`IPFS JSON upload failed: ${error}`);
  }

  const result: PinataUploadResponse = await response.json();
  return result.IpfsHash;
}

export function getIpfsUrl(cid: string): string {
  return `https://${PINATA_GATEWAY}/ipfs/${cid}`;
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
