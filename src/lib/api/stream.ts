import type { ComposeSDK } from '@compose-market/sdk';
import { api, RETRY_POLICY } from './client';
import { emitPayment, type PaymentEvent } from '../bus';
import { openGate } from '../gate';

export class UnpaidError extends Error {
  readonly status = 402;
  constructor(message = 'Payment required') {
    super(message);
    this.name = 'UnpaidError';
  }
}

export async function watch(
  path: string,
  signal: AbortSignal,
  receive: (value: any) => boolean | Promise<boolean>,
  options?: Parameters<ComposeSDK['fetch']>[1],
): Promise<void> {
  for (let attempt = 0; !signal.aborted; attempt++) {
    let response: Response | undefined;
    let disconnected: unknown;
    try {
      response = await api.fetch(path, { ...options, signal });
    } catch (error) {
      disconnected = error;
    }
    if (signal.aborted) return;
    if (response && !response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result?.error || 'Could not follow generation');
    }
    if (response) {
      if (!response.body) throw new Error('Generation stream is unavailable');
      const reader = response.body.getReader();
      const abort = () => {
        void reader.cancel().catch(() => {});
      };
      signal.addEventListener('abort', abort, { once: true });
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (!signal.aborted) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await reader.read();
          } catch (error) {
            disconnected = error;
            break;
          }
          if (chunk.done) {
            disconnected = new Error('Generation stream interrupted');
            break;
          }
          buffer += decoder.decode(chunk.value, { stream: true });
          let newline: number;
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (line.trim() && (await receive(JSON.parse(line)))) return;
          }
        }
      } finally {
        signal.removeEventListener('abort', abort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    if (signal.aborted) return;
    if (attempt >= RETRY_POLICY.maxRetries) throw disconnected;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(
        done,
        Math.min(RETRY_POLICY.initialDelayMs * 2 ** attempt, RETRY_POLICY.maxDelayMs),
      );
      signal.addEventListener('abort', done, { once: true });
    });
  }
}

export async function readNdjson<T extends { type?: string } = Record<string, any>>(
  res: Response,
  onEvent: (ev: T) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (res.status === 402) {
    const data = await res.json().catch(() => ({}));
    throw new UnpaidError(typeof data?.error === 'string' && data.error ? data.error : 'Payment required');
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(typeof data?.error === 'string' && data.error ? data.error : 'Request failed');
  }
  if (!res.body) throw new Error('Stream unavailable');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
      reader.releaseLock();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const dispatch = (parsed: T) => {
    if (parsed.type === 'ping') return;
    if (parsed.type === 'payment') {
      emitPayment(parsed as unknown as PaymentEvent);
    }
    onEvent(parsed);
  };

  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done || signal?.aborted) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (signal?.aborted) break;
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          dispatch(JSON.parse(trimmed) as T);
        } catch {
          // Skip malformed chunk
        }
      }
    }
    const tail = buf.trim();
    if (tail && !signal?.aborted) {
      try {
        dispatch(JSON.parse(tail) as T);
      } catch {
        // Ignore partial trailing line
      }
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

export async function runPaid<T>(
  execute: () => Promise<T>,
  options?: { action?: 'studio' | 'stream'; reason?: string; signal?: AbortSignal },
): Promise<T> {
  try {
    return await execute();
  } catch (err) {
    if (err instanceof UnpaidError && !options?.signal?.aborted) {
      const ready = await openGate({
        steps: ['login', 'funding'],
        action: options?.action ?? 'studio',
        reason: options?.reason ?? err.message,
        force: true,
      });
      if (ready && !options?.signal?.aborted) {
        return execute();
      }
    }
    throw err;
  }
}

export async function runStream<T extends { type?: string } = Record<string, any>>(
  path: string,
  init: Parameters<ComposeSDK['fetch']>[1],
  onEvent: (ev: T) => void,
  options?: { retryPaid?: boolean; action?: 'studio' | 'stream'; reason?: string },
): Promise<void> {
  const exec = async () => {
    const res = await api.fetch(path, init);
    await readNdjson<T>(res, onEvent, init?.signal ?? undefined);
  };
  if (options?.retryPaid) {
    return runPaid(exec, { action: options.action, reason: options.reason, signal: init?.signal ?? undefined });
  }
  return exec();
}
