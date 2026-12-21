import type { ScrapedPage, SearchHit } from "./types.js";

export interface SearchOptions { limit: number; signal?: AbortSignal; recency?: "day" | "week" | "month" | "year" }
export interface ScrapeOptions { maxChars: number; signal?: AbortSignal }

/** Contract every research provider implements. Add a provider = implement this and register it. */
export interface ResearchProvider {
  readonly name: string;
  isConfigured(): boolean;
  search(query: string, opts: SearchOptions): Promise<SearchHit[]>;
  scrape(url: string, opts: ScrapeOptions): Promise<ScrapedPage>;
}
