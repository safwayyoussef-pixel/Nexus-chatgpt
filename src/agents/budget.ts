import { budgetError } from "../core/errors.js";
import type { NexusConfig } from "../core/config.js";
import type { UsageStats } from "../research/types.js";

export const emptyUsage = (): UsageStats => ({ searches: 0, scrapes: 0, retries: 0, failures: 0, estimatedCredits: 0, cachedHits: 0 });

export function addUsage(a: UsageStats, b: UsageStats): UsageStats {
  return {
    searches: a.searches + b.searches, scrapes: a.scrapes + b.scrapes, retries: a.retries + b.retries,
    failures: a.failures + b.failures, estimatedCredits: a.estimatedCredits + b.estimatedCredits, cachedHits: a.cachedHits + b.cachedHits,
  };
}

/** Hard, job-wide limits on queries, pages and estimated credits. Reservation is synchronous, so parallel tracks cannot overspend. */
export class JobBudget {
  readonly usage: UsageStats;
  constructor(private readonly cfg: Pick<NexusConfig, "maxQueriesPerJob" | "maxPagesPerJob" | "maxCreditsPerJob" | "creditCostSearch" | "creditCostScrape">, initial: Partial<UsageStats> = {}) {
    this.usage = { ...emptyUsage(), ...initial };
  }
  get remainingCredits(): number { return this.cfg.maxCreditsPerJob - this.usage.estimatedCredits; }
  get remainingQueries(): number { return this.cfg.maxQueriesPerJob - this.usage.searches; }
  get remainingPages(): number { return this.cfg.maxPagesPerJob - this.usage.scrapes; }
  canSearch(): boolean { return this.remainingQueries > 0 && this.remainingCredits >= this.cfg.creditCostSearch; }
  canScrape(): boolean { return this.remainingPages > 0 && this.remainingCredits >= this.cfg.creditCostScrape; }
  reserveSearch(): void {
    if (this.remainingQueries <= 0) throw budgetError(`Query budget exhausted (${this.cfg.maxQueriesPerJob} searches per job).`);
    if (this.remainingCredits < this.cfg.creditCostSearch) throw budgetError(`Credit budget exhausted (${this.cfg.maxCreditsPerJob} estimated credits per job).`);
    this.usage.searches++; this.usage.estimatedCredits += this.cfg.creditCostSearch;
  }
  reserveScrape(): void {
    if (this.remainingPages <= 0) throw budgetError(`Page budget exhausted (${this.cfg.maxPagesPerJob} pages per job).`);
    if (this.remainingCredits < this.cfg.creditCostScrape) throw budgetError(`Credit budget exhausted (${this.cfg.maxCreditsPerJob} estimated credits per job).`);
    this.usage.scrapes++; this.usage.estimatedCredits += this.cfg.creditCostScrape;
  }
  /** Retryable provider failures (5xx, 429, timeouts) are not billed, so give the reservation back; otherwise a later retry could not re-attempt them. */
  refundSearch(): void { this.usage.searches = Math.max(0, this.usage.searches - 1); this.usage.estimatedCredits = Math.max(0, this.usage.estimatedCredits - this.cfg.creditCostSearch); }
  refundScrape(): void { this.usage.scrapes = Math.max(0, this.usage.scrapes - 1); this.usage.estimatedCredits = Math.max(0, this.usage.estimatedCredits - this.cfg.creditCostScrape); }
  /** Add credits for retries that actually reached the provider is intentionally NOT done: failed/429 calls are not billed. */
  noteRetry(): void { this.usage.retries++; }
  noteFailure(): void { this.usage.failures++; }
  noteCached(): void { this.usage.cachedHits++; }
}
