export type ErrorKind =
  | "rate_limit" | "timeout" | "network" | "server" | "auth" | "client"
  | "budget" | "cancelled" | "validation" | "not_found" | "config" | "internal";

/** Base error for everything Nexus throws deliberately. */
export class NexusError extends Error {
  readonly kind: ErrorKind;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly hint?: string;
  constructor(
    message: string,
    opts: { kind: ErrorKind; retryable?: boolean; status?: number; retryAfterMs?: number; hint?: string; cause?: unknown },
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "NexusError";
    this.kind = opts.kind;
    this.retryable = opts.retryable ?? false;
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts.hint !== undefined) this.hint = opts.hint;
  }
}

export const validationError = (message: string, hint?: string) =>
  new NexusError(message, { kind: "validation", ...(hint ? { hint } : {}) });
export const notFound = (message: string, hint?: string) =>
  new NexusError(message, { kind: "not_found", ...(hint ? { hint } : {}) });
export const configError = (message: string, hint?: string) =>
  new NexusError(message, { kind: "config", ...(hint ? { hint } : {}) });
export const budgetError = (message: string) =>
  new NexusError(message, { kind: "budget", hint: "Raise the relevant NEXUS_MAX_* limit or start a narrower investigation." });
export const cancelledError = (message = "Operation cancelled") =>
  new NexusError(message, { kind: "cancelled" });

export function isCancelled(err: unknown): boolean {
  return err instanceof NexusError
    ? err.kind === "cancelled"
    : err instanceof Error && (err.name === "AbortError" || err.name === "CancelledError");
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : "Unknown error";
}
