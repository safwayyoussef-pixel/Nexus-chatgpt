import { NexusError, errorMessage, isCancelled } from "../core/errors.js";
import { classifyError } from "./retry.js";
import { CircuitBreaker } from "./circuit.js";
import type { ResearchProvider, ScrapeOptions, SearchOptions } from "../research/provider.js";
import type { ScrapedPage, SearchHit } from "../research/types.js";

export interface ProviderHealth { name: string; configured: boolean; circuit: string; consecutiveFailures: number; lastError?: string }

/**
 * Ordered provider chain with a circuit breaker per provider. Operations try providers in order;
 * a provider whose circuit is open is skipped. If every provider fails, the aggregated error is
 * thrown with the retryable flag preserved so the caller's retry policy can decide what to do.
 */
export class ProviderChain {
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly lastErrors = new Map<string, string>();
  constructor(readonly providers: ResearchProvider[], breakerFactory: () => CircuitBreaker = () => new CircuitBreaker()) {
    for (const p of providers) this.breakers.set(p.name, breakerFactory());
  }

  configured(): ResearchProvider[] { return this.providers.filter(p => p.isConfigured()); }

  health(): ProviderHealth[] {
    return this.providers.map(p => {
      const b = this.breakers.get(p.name)!;
      const last = this.lastErrors.get(p.name);
      return { name: p.name, configured: p.isConfigured(), circuit: b.state, consecutiveFailures: b.consecutiveFailures, ...(last ? { lastError: last } : {}) };
    });
  }

  search(query: string, opts: SearchOptions): Promise<{ hits: SearchHit[]; provider: string; fallbackUsed: boolean }> {
    return this.run("search", p => p.search(query, opts));
  }

  async scrape(url: string, opts: ScrapeOptions): Promise<{ page: ScrapedPage; provider: string; fallbackUsed: boolean }> {
    const r = await this.run("scrape", p => p.scrape(url, opts));
    return { page: r.hits, provider: r.provider, fallbackUsed: r.fallbackUsed };
  }

  private async run<T>(op: string, fn: (p: ResearchProvider) => Promise<T>): Promise<{ hits: T; provider: string; fallbackUsed: boolean }> {
    const candidates = this.configured();
    if (candidates.length === 0) {
      throw new NexusError("No research provider is configured.", {
        kind: "config",
        hint: "Set FIRECRAWL_API_KEY (see .env.example or run `node nexus-server.mjs setup`).",
      });
    }
    const errors: Array<{ provider: string; err: unknown }> = [];
    let idx = 0;
    for (const p of candidates) {
      const breaker = this.breakers.get(p.name)!;
      if (!breaker.canAttempt()) {
        errors.push({ provider: p.name, err: new NexusError(`${p.name} circuit open (cooling down ${Math.ceil(breaker.msUntilRetry() / 1000)}s)`, { kind: "server", retryable: true, retryAfterMs: breaker.msUntilRetry() }) });
        idx++;
        continue;
      }
      try {
        const out = await fn(p);
        breaker.recordSuccess();
        return { hits: out, provider: p.name, fallbackUsed: idx > 0 };
      } catch (err) {
        if (isCancelled(err)) throw err;
        const c = classifyError(err);
        // Permanent faults (404 page, bad key, no credits) say nothing about provider health and must not trip the breaker:
        // otherwise fixing a key and retrying immediately would still be refused.
        if (!["client", "validation", "auth", "budget", "config"].includes(c.kind)) breaker.recordFailure();
        this.lastErrors.set(p.name, errorMessage(err).slice(0, 300));
        errors.push({ provider: p.name, err });
        // A bad key or an exhausted budget on one provider shouldn't stop us trying the next.
        idx++;
      }
    }
    const classes = errors.map(e => classifyError(e.err));
    const retryable = classes.some(c => c.retryable);
    const retryAfterMs = Math.max(0, ...classes.map(c => c.retryAfterMs ?? 0)) || undefined;
    const primary = classes.find(c => c.retryable) ?? classes[0]!;
    throw new NexusError(
      `All providers failed for ${op}: ` + errors.map(e => `${e.provider}: ${errorMessage(e.err)}`).join("; "),
      { kind: primary.kind, retryable, ...(retryAfterMs ? { retryAfterMs } : {}), ...(primary.status ? { status: primary.status } : {}) },
    );
  }
}
