import { NexusError, isCancelled, errorMessage, type ErrorKind } from "../core/errors.js";
import { sleep } from "../core/util.js";
import { redact } from "../core/secrets.js";

export interface Classification {
  kind: ErrorKind;
  retryable: boolean;
  retryAfterMs?: number;
  status?: number;
}

/** Decide whether a failure is worth retrying. Permanent errors (bad key, 4xx) are never retried. */
export function classifyError(err: unknown): Classification {
  if (err instanceof NexusError) {
    const c: Classification = { kind: err.kind, retryable: err.retryable };
    if (err.retryAfterMs !== undefined) c.retryAfterMs = err.retryAfterMs;
    if (err.status !== undefined) c.status = err.status;
    return c;
  }
  if (isCancelled(err)) return { kind: "cancelled", retryable: false };
  const e = err as { name?: string; code?: string; cause?: { code?: string } };
  const code = e?.code ?? e?.cause?.code;
  if (e?.name === "TimeoutError" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") return { kind: "timeout", retryable: true };
  if (["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "UND_ERR_SOCKET"].includes(String(code))) return { kind: "network", retryable: true };
  if (err instanceof TypeError && /fetch failed|network/i.test(err.message)) return { kind: "network", retryable: true };
  return { kind: "internal", retryable: false };
}

export function classifyHttpStatus(status: number): { kind: ErrorKind; retryable: boolean } {
  if (status === 429) return { kind: "rate_limit", retryable: true };
  if (status === 408 || status === 425) return { kind: "timeout", retryable: true };
  if (status === 401 || status === 403) return { kind: "auth", retryable: false };
  if (status === 402) return { kind: "budget", retryable: false };       // provider out of credits
  if (status >= 500) return { kind: "server", retryable: true };
  if (status >= 400) return { kind: "client", retryable: false };
  return { kind: "internal", retryable: false };
}

/** Parse a Retry-After header (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const when = Date.parse(value);
  return Number.isFinite(when) ? Math.max(0, when - now) : undefined;
}

export interface RetryOptions {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  signal?: AbortSignal;
  /** Injected for deterministic tests. Must return [0,1). */
  random?: () => number;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (info: { attempt: number; delayMs: number; error: Classification & { message: string } }) => void;
  /** Give up waiting for a rate limit that asks for longer than this; surfaced as a retryable job-level wait. */
  maxInlineWaitMs?: number;
}

export interface RetryOutcome<T> { value: T; attempts: number }

/** Exponential backoff with full jitter; honours Retry-After; stops on permanent errors. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<RetryOutcome<T>> {
  const random = opts.random ?? Math.random;
  const sleepFn = opts.sleepFn ?? sleep;
  let attempt = 0;
  for (;;) {
    try {
      return { value: await fn(attempt), attempts: attempt + 1 };
    } catch (err) {
      const c = classifyError(err);
      if (!c.retryable || attempt >= opts.maxRetries || opts.signal?.aborted) throw err;
      const expo = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** attempt);
      let delay = Math.floor(random() * expo) + Math.floor(expo / 2);       // jitter in [expo/2, 1.5*expo)
      delay = Math.min(delay, opts.maxDelayMs);
      if (c.retryAfterMs !== undefined) delay = Math.max(delay, Math.min(c.retryAfterMs, opts.maxDelayMs));
      if (opts.maxInlineWaitMs !== undefined && c.retryAfterMs !== undefined && c.retryAfterMs > opts.maxInlineWaitMs) throw err;
      opts.onRetry?.({ attempt: attempt + 1, delayMs: delay, error: { ...c, message: redact(errorMessage(err)) } });
      await sleepFn(delay, opts.signal);
      attempt++;
    }
  }
}
