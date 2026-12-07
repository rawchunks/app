import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { generateCover, uploadCover, type GenerateCoverPayload } from '@/lib/api/media';
import { UnpaidError } from '@/lib/api/stream';
import { openGate } from '@/lib/gate';

export interface UseCoverOptions {
  userAddress?: string | null;
  onResolved: (imageUrl: string) => void;
}

export interface GenerateCoverOptions {
  silent?: boolean;
  userAddress?: string | null;
  requireGate?: boolean;
  retry?: boolean;
}

export function useCover({ userAddress, onResolved }: UseCoverOptions) {
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const reqIdRef = useRef(0);
  const addressRef = useRef(userAddress ?? null);
  addressRef.current = userAddress ?? null;
  const onResolvedRef = useRef(onResolved);
  onResolvedRef.current = onResolved;

  const abort = useCallback(() => {
    reqIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
  }, []);

  useEffect(() => () => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const upload = useCallback(async (file: File, options?: { silent?: boolean; userAddress?: string | null }): Promise<string | null> => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const reqId = ++reqIdRef.current;
    setBusy(true);
    try {
      const activeAddr = options?.userAddress ?? addressRef.current ?? undefined;
      const imageUrl = await uploadCover(file, {
        userAddress: activeAddr,
        signal: controller.signal,
      });
      if (reqId !== reqIdRef.current || controller.signal.aborted) return null;
      onResolvedRef.current(imageUrl);
      if (!options?.silent) toast.success('Cover uploaded');
      return imageUrl;
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || reqId !== reqIdRef.current) return null;
      if (!options?.silent) {
        toast.error(err instanceof Error ? err.message : 'Could not upload cover');
      }
      return null;
    } finally {
      if (reqId === reqIdRef.current) {
        setBusy(false);
        if (abortRef.current === controller) abortRef.current = null;
      }
    }
  }, []);

  const generate = useCallback(
    async (
      payload: GenerateCoverPayload,
      options: GenerateCoverOptions = {},
    ): Promise<string | null> => {
      const { silent = false, requireGate = true, retry = false } = options;

      if (!silent && requireGate) {
        const wasLoggedIn = Boolean(options.userAddress ?? addressRef.current);
        const ready = await openGate({
          steps: wasLoggedIn ? ['terms', 'funding'] : ['login', 'terms', 'funding'],
        });
        if (!ready) return null;
      }

      const activeAddr = options.userAddress ?? addressRef.current;
      if (!activeAddr) return null;

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqId = ++reqIdRef.current;
      setBusy(true);

      try {
        const imageUrl = await generateCover(payload, {
          userAddress: activeAddr,
          signal: controller.signal,
        });
        if (reqId !== reqIdRef.current || controller.signal.aborted) return null;
        onResolvedRef.current(imageUrl);
        if (!silent) toast.success('Cover generated');
        return imageUrl;
      } catch (err) {
        if ((err as Error)?.name === 'AbortError' || reqId !== reqIdRef.current) return null;
        if (err instanceof UnpaidError) {
          if (!silent && !retry) {
            const ready = await openGate({
              steps: ['terms', 'funding'],
              reason: 'Session budget exhausted',
            });
            if (ready && reqId === reqIdRef.current) {
              return generate(payload, { ...options, retry: true, requireGate: false });
            }
          }
          return null;
        }
        if (!silent) {
          toast.error(err instanceof Error ? err.message : 'Could not generate cover');
        }
        return null;
      } finally {
        if (reqId === reqIdRef.current) {
          setBusy(false);
          if (abortRef.current === controller) abortRef.current = null;
        }
      }
    },
    [],
  );

  return {
    busy,
    upload,
    generate,
    abort,
  };
}
