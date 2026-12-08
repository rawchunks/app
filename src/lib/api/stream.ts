import type { ComposeSDK } from '@compose-market/sdk';
import { api } from './client';
import { emitPayment, type PaymentEvent } from '../bus';
import { openGate } from '../gate';

const STREAM_MAX_RETRIES = 12;
const STREAM_INITIAL_BACKOFF_MS = 400;
const STREAM_MAX_BACKOFF_MS = 5_000;
const STATUS_POLL_MAX_ATTEMPTS = 12;
const GENERATION_EVENTS_PREFIX = '/api/generation/events/';

export class UnpaidError extends Error {
  readonly status = 402;
  constructor(message = 'Payment required') {
    super(message);
    this.name = 'UnpaidError';
  }
}

export class StreamError extends Error {
  readonly status?: number;
  readonly terminal: boolean;
  constructor(message: string, options?: { status?: number; terminal?: boolean }) {
    super(message);
    this.name = 'StreamError';
    this.status = options?.status;
    this.terminal = Boolean(options?.terminal);
  }
}

export interface WatchOptions {
  statusPath?: string;
  maxRetries?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  statusPollAttempts?: number;
}

function isTerminalHttpStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function deriveStatusPath(path: string, explicit?: string): string | null {
  if (explicit) return explicit;
  if (path.startsWith(GENERATION_EVENTS_PREFIX)) {
    return `/api/generation/status/${path.slice(GENERATION_EVENTS_PREFIX.length)}`;
  }
  return null;
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const data = await response.json();
    if (typeof data?.error === 'string' && data.error) return data.error;
  } catch (err) {
    console.warn('[stream] Could not parse error payload:', err);
  }
  return fallback;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

async function pollStatusOnce(
  statusPath: string,
  signal: AbortSignal,
  receive: (value: any) => boolean | Promise<boolean>,
  fetchOptions?: Parameters<ComposeSDK['fetch']>[1],
): Promise<{ done: boolean; transientError?: Error }> {
  let response: Response;
  try {
    response = await api.fetch(statusPath, { ...fetchOptions, signal });
  } catch (err) {
    return {
      done: false,
      transientError: err instanceof Error ? err : new Error('Status check interrupted'),
    };
  }
  if (signal.aborted) return { done: true };
  if (!response.ok) {
    const msg = await readErrorMessage(response, 'Could not check generation status');
    if (isTerminalHttpStatus(response.status)) {
      throw new StreamError(msg, { status: response.status, terminal: true });
    }
    return { done: false, transientError: new StreamError(msg, { status: response.status, terminal: false }) };
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch (err) {
    return {
      done: false,
      transientError: err instanceof Error ? err : new Error('Invalid status response'),
    };
  }
  if (data && (await receive(data))) {
    return { done: true };
  }
  return { done: false };
}

export async function watch(
  path: string,
  signal: AbortSignal,
  receive: (value: any) => boolean | Promise<boolean>,
  options?: Parameters<ComposeSDK['fetch']>[1] & { watchConfig?: WatchOptions },
): Promise<void> {
  const { watchConfig, ...fetchOptions } = options ?? {};
  const maxRetries = watchConfig?.maxRetries ?? STREAM_MAX_RETRIES;
  const initialBackoffMs = watchConfig?.initialBackoffMs ?? STREAM_INITIAL_BACKOFF_MS;
  const maxBackoffMs = watchConfig?.maxBackoffMs ?? STREAM_MAX_BACKOFF_MS;
  const statusPollAttempts = watchConfig?.statusPollAttempts ?? STATUS_POLL_MAX_ATTEMPTS;
  const statusPath = deriveStatusPath(path, watchConfig?.statusPath);

  let disconnects = 0;

  while (!signal.aborted) {
    let response: Response | undefined;
    let disconnected: unknown;
    try {
      response = await api.fetch(path, { ...fetchOptions, signal });
    } catch (error) {
      disconnected = error;
    }
    if (signal.aborted) return;

    if (response && !response.ok) {
      const message = await readErrorMessage(response, 'Could not follow generation');
      if (isTerminalHttpStatus(response.status)) {
        throw new StreamError(message, { status: response.status, terminal: true });
      }
      disconnected = new StreamError(message, { status: response.status, terminal: false });
      response = undefined;
    }

    if (response) {
      if (!response.body) {
        disconnected = new StreamError('Generation stream is unavailable', { terminal: false });
      } else {
        const reader = response.body.getReader();
        const abort = () => {
          void reader.cancel().catch((cancelErr) => {
            console.warn('[stream] Stream reader cancel warning:', cancelErr);
          });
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
              disconnected = new StreamError('Generation stream interrupted', { terminal: false });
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
          try {
            await reader.cancel();
          } catch (cancelErr) {
            console.warn('[stream] Stream reader cleanup warning:', cancelErr);
          }
          reader.releaseLock();
        }
      }
    }

    if (signal.aborted) return;

    // After a stream interruption, immediately probe the HTTP status endpoint when available
    // so jobs that finalized during a server restart complete on the first poll.
    if (statusPath) {
      const polled = await pollStatusOnce(statusPath, signal, receive, fetchOptions);
      if (polled.done || signal.aborted) return;
      if (polled.transientError) {
        disconnected = polled.transientError;
      }
    }

    if (disconnects >= maxRetries) {
      if (statusPath) {
        for (let pollAttempt = 0; pollAttempt < statusPollAttempts && !signal.aborted; pollAttempt++) {
          const delayMs = Math.min(
            initialBackoffMs * 2 ** Math.min(pollAttempt, 4),
            maxBackoffMs,
          );
          await sleepAbortable(delayMs, signal);
          if (signal.aborted) return;
          const polled = await pollStatusOnce(statusPath, signal, receive, fetchOptions);
          if (polled.done || signal.aborted) return;
          if (polled.transientError) {
            disconnected = polled.transientError;
          }
        }
      }
      if (signal.aborted) return;
      if (disconnected instanceof StreamError) throw disconnected;
      throw new StreamError(
        disconnected instanceof Error ? disconnected.message : 'Generation stream interrupted',
        { terminal: false },
      );
    }

    const delayMs = Math.min(
      initialBackoffMs * 2 ** Math.min(disconnects, 4),
      maxBackoffMs,
    );
    disconnects += 1;
    await sleepAbortable(delayMs, signal);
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
