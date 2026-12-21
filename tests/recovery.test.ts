import { describe, expect, it } from "vitest";
import { classifyError, classifyHttpStatus, parseRetryAfter, withRetry } from "../src/recovery/retry.js";
import { CircuitBreaker } from "../src/recovery/circuit.js";
import { ProviderChain } from "../src/recovery/fallback.js";
import { NexusError } from "../src/core/errors.js";
import { MockProvider } from "./helpers.js";

const transient = () => new NexusError("temp", { kind: "server", retryable: true });
const permanent = () => new NexusError("bad key", { kind: "auth", retryable: false, status: 401 });
const opts = (extra = {}) => ({ maxRetries: 3, baseDelayMs: 100, maxDelayMs: 10_000, random: () => 0.5, sleepFn: async () => {}, ...extra });

describe("withRetry", () => {
  it("retries transient errors then succeeds, reporting attempts", async () => {
    let n = 0;
    const r = await withRetry(async () => { if (++n < 3) throw transient(); return "ok"; }, opts());
    expect(r).toEqual({ value: "ok", attempts: 3 });
  });
  it("uses exponential backoff with jitter within [expo/2, 1.5*expo)", async () => {
    const delays: number[] = [];
    let n = 0;
    await withRetry(async () => { if (++n < 4) throw transient(); return 1; }, opts({ sleepFn: async (ms: number) => { delays.push(ms); }, random: () => 0 }));
    expect(delays).toEqual([50, 100, 200]);               // expo = 100,200,400 ; jitter factor 0 → expo/2
    delays.length = 0; n = 0;
    await withRetry(async () => { if (++n < 3) throw transient(); return 1; }, opts({ sleepFn: async (ms: number) => { delays.push(ms); }, random: () => 0.999 }));
    expect(delays[0]).toBeGreaterThan(100); expect(delays[0]).toBeLessThan(150);
  });
  it("never retries permanent errors", async () => {
    let n = 0;
    await expect(withRetry(async () => { n++; throw permanent(); }, opts())).rejects.toThrow("bad key");
    expect(n).toBe(1);
  });
  it("gives up after maxRetries and rethrows the last error", async () => {
    let n = 0;
    await expect(withRetry(async () => { n++; throw transient(); }, opts({ maxRetries: 2 }))).rejects.toThrow("temp");
    expect(n).toBe(3);
  });
  it("honours Retry-After as a minimum delay (capped by maxDelay)", async () => {
    const delays: number[] = [];
    let n = 0;
    await withRetry(async () => { if (++n < 2) throw new NexusError("rl", { kind: "rate_limit", retryable: true, retryAfterMs: 5000 }); return 1; }, opts({ sleepFn: async (ms: number) => { delays.push(ms); } }));
    expect(delays[0]).toBe(5000);
  });
  it("does not wait inline when Retry-After exceeds the inline limit (job-level wait takes over)", async () => {
    let n = 0;
    await expect(withRetry(async () => { n++; throw new NexusError("rl", { kind: "rate_limit", retryable: true, retryAfterMs: 60_000 }); }, opts({ maxInlineWaitMs: 1000 }))).rejects.toThrow("rl");
    expect(n).toBe(1);
  });
  it("stops promptly when aborted during backoff", async () => {
    const ac = new AbortController();
    const p = withRetry(async () => { throw transient(); }, { maxRetries: 5, baseDelayMs: 5000, maxDelayMs: 5000, signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    await expect(p).rejects.toMatchObject({ kind: "cancelled" });
  });
  it("onRetry reports redacted diagnostics", async () => {
    const seen: any[] = [];
    let n = 0;
    await withRetry(async () => { if (++n < 2) throw transient(); return 1; }, opts({ onRetry: (i: any) => seen.push(i) }));
    expect(seen[0]).toMatchObject({ attempt: 1, error: { kind: "server", retryable: true } });
  });
});

describe("classification", () => {
  it("maps HTTP statuses", () => {
    expect(classifyHttpStatus(429)).toEqual({ kind: "rate_limit", retryable: true });
    expect(classifyHttpStatus(401).retryable).toBe(false);
    expect(classifyHttpStatus(402).kind).toBe("budget");
    expect(classifyHttpStatus(404)).toEqual({ kind: "client", retryable: false });
    expect(classifyHttpStatus(503).retryable).toBe(true);
  });
  it("classifies raw node errors", () => {
    expect(classifyError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toMatchObject({ kind: "network", retryable: true });
    expect(classifyError(Object.assign(new Error("x"), { name: "TimeoutError" }))).toMatchObject({ kind: "timeout", retryable: true });
    expect(classifyError(new Error("mystery")).retryable).toBe(false);
  });
  it("parses Retry-After seconds and dates", () => {
    expect(parseRetryAfter("3")).toBe(3000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4000)).toBe(6000);
    expect(parseRetryAfter(undefined)).toBeUndefined();
  });
});

describe("CircuitBreaker", () => {
  it("opens after threshold, half-opens after cooldown, closes on success", () => {
    let t = 0;
    const b = new CircuitBreaker(3, 1000, () => t);
    expect(b.state).toBe("closed");
    b.recordFailure(); b.recordFailure();
    expect(b.canAttempt()).toBe(true);
    b.recordFailure();
    expect(b.state).toBe("open"); expect(b.canAttempt()).toBe(false);
    t = 1001;
    expect(b.state).toBe("half-open"); expect(b.canAttempt()).toBe(true);
    b.recordSuccess();
    expect(b.state).toBe("closed");
  });
});

describe("ProviderChain fallback", () => {
  it("falls back to the secondary provider when the primary fails and flags it", async () => {
    const a = new MockProvider(undefined, "primary"), b = new MockProvider(undefined, "secondary");
    a.alwaysFail.set("search", transient());
    const chain = new ProviderChain([a, b]);
    const r = await chain.search("acme solar panel", { limit: 3 });
    expect(r.provider).toBe("secondary"); expect(r.fallbackUsed).toBe(true); expect(r.hits.length).toBeGreaterThan(0);
  });
  it("skips a provider whose circuit is open without calling it", async () => {
    const a = new MockProvider(undefined, "primary"), b = new MockProvider(undefined, "secondary");
    a.alwaysFail.set("search", transient());
    const chain = new ProviderChain([a, b], () => new CircuitBreaker(2, 60_000));
    for (let i = 0; i < 3; i++) await chain.search("acme", { limit: 1 });
    expect(a.calls.search.length).toBe(2);                 // third call skipped primary entirely
    expect(chain.health()[0]!.circuit).toBe("open");
  });
  it("a permanent client fault (404) does not trip the breaker", async () => {
    const a = new MockProvider();
    const chain = new ProviderChain([a], () => new CircuitBreaker(1, 60_000));
    await expect(chain.scrape("https://nowhere.test/x", { maxChars: 10 })).rejects.toMatchObject({ kind: "client" });
    expect(chain.health()[0]!.circuit).toBe("closed");
  });
  it("aggregates errors when every provider fails and preserves retryability", async () => {
    const a = new MockProvider(undefined, "a"), b = new MockProvider(undefined, "b");
    a.alwaysFail.set("search", transient()); b.alwaysFail.set("search", permanent());
    await expect(new ProviderChain([a, b]).search("q", { limit: 1 })).rejects.toMatchObject({ retryable: true, message: expect.stringContaining("All providers failed") });
  });
  it("reports a config error when nothing is configured", async () => {
    const a = new MockProvider(); a.configured = false;
    await expect(new ProviderChain([a]).search("q", { limit: 1 })).rejects.toMatchObject({ kind: "config" });
  });
  it("lets cancellation through untouched", async () => {
    const a = new MockProvider(); a.alwaysFail.set("search", Object.assign(new Error("x"), { name: "AbortError" }));
    await expect(new ProviderChain([a]).search("q", { limit: 1 })).rejects.toMatchObject({ name: "AbortError" });
    expect(new ProviderChain([a]).health()[0]!.consecutiveFailures).toBe(0);
  });
});
