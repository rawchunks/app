import { useCallback, useEffect, useMemo, useRef } from 'react';

export interface ScopeGuard {
  generation: number;
  isCurrent: (capturedGeneration?: number, capturedKey?: string) => boolean;
  assertCurrent: (extraCheck?: () => boolean) => void;
  mountedRef: React.RefObject<boolean>;
}

const DEFAULT_ERROR = 'The signer or selected network changed; retry the operation';

export function useScopeGuard(scopeKey: string, errorMessage = DEFAULT_ERROR): ScopeGuard {
  const current = useRef({ key: scopeKey, generation: 0 });
  if (current.current.key !== scopeKey) {
    current.current = { key: scopeKey, generation: current.current.generation + 1 };
  }
  const generation = current.current.generation;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isCurrent = useCallback(
    (capturedGeneration = generation, capturedKey = scopeKey) =>
      mountedRef.current &&
      current.current.generation === capturedGeneration &&
      current.current.key === capturedKey,
    [generation, scopeKey],
  );

  const assertCurrent = useCallback(
    (extraCheck?: () => boolean) => {
      if (
        !mountedRef.current ||
        current.current.generation !== generation ||
        current.current.key !== scopeKey ||
        (extraCheck && !extraCheck())
      ) {
        throw new Error(errorMessage);
      }
    },
    [generation, scopeKey, errorMessage],
  );

  return useMemo(
    () => ({ generation, isCurrent, assertCurrent, mountedRef }),
    [generation, isCurrent, assertCurrent],
  );
}
