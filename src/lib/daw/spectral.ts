/**
 * Client Off-Main-Thread COLA STFT Spectral Surgery (`spectral.ts`)
 * - Re-exports pure COLA STFT surgery types & kernel from `worker/spectral.ts`
 * - Delegates async edits to the dedicated static Vite `?worker` module via `worker/pool.ts`
 *   (zero `.toString()` Blob hacks, zero CSP `blob:` requirements, zero main-thread stalls)
 */

import {
  runSpectralSurgery,
  runSpectralSurgerySync,
  type SpectralBox,
  type SpectralBrushStroke,
  type SpectralCombSpec,
  type SpectralEditRequest,
  type SpectralEditResult,
  type SpectralLassoPoint,
  type SpectralOpKind,
  type SpectralWorkerResponse,
} from './worker/spectral';
import { callSpectralWorker } from './worker/pool';

export {
  runSpectralSurgery,
  runSpectralSurgerySync,
  type SpectralBox,
  type SpectralBrushStroke,
  type SpectralCombSpec,
  type SpectralEditRequest,
  type SpectralEditResult,
  type SpectralLassoPoint,
  type SpectralOpKind,
};

/**
 * Applies phase-preserving COLA STFT spectral surgery off the main thread via the static
 * Vite `?worker` module (`worker/spectral.ts`, zero Blob hacks / zero main-thread stalls).
 */
export async function applySpectralEdit(req: SpectralEditRequest): Promise<SpectralEditResult> {
  const clonedChannels = req.channels.map((ch) => new Float32Array(ch));
  const transfer: Transferable[] = clonedChannels.map((ch) => ch.buffer);
  const res = await callSpectralWorker<
    Extract<SpectralWorkerResponse, { ok: true; kind: 'surgery' }>
  >(
    {
      kind: 'surgery',
      req: { ...req, channels: clonedChannels },
    },
    transfer,
  );
  return res.result;
}
