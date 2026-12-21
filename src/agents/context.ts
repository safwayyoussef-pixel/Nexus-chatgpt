import type { NexusConfig } from "../core/config.js";
import type { Logger } from "../core/logger.js";
import type { Semaphore } from "../core/util.js";
import type { ProviderChain } from "../recovery/fallback.js";
import type { JobBudget } from "./budget.js";

export interface StoredPage {
  sourceId: string;
  url: string;
  title?: string;
  content: string;                 // sanitized, bounded
  author?: string;
  publishedAt?: string;
  modifiedAt?: string;
  siteName?: string;
  language?: string;
  finalUrl?: string;
  warnings: string[];
  provider: string;
  fetchedAt: string;
}

/** Key/value cache that survives restarts (backed by SQLite in production, a Map in tests). */
export interface CheckpointStore {
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): void;
}
export interface PageStore {
  get(sourceId: string): StoredPage | undefined;
  put(page: StoredPage): void;
}

export interface ResearchContext {
  config: NexusConfig;
  chain: ProviderChain;
  budget: JobBudget;
  signal: AbortSignal;
  logger: Logger;
  checkpoints: CheckpointStore;
  pages: PageStore;
  requestSem: Semaphore;
  /** Single-flight map so two tracks needing the same URL share one scrape. */
  inflight: Map<string, Promise<StoredPage | { error: Error }>>;
  event(level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>): void;
  now(): number;
}
