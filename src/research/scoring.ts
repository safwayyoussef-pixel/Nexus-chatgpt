import { contentTokens } from "./text.js";
import { registrableDomain, hostname } from "./urls.js";

export function queryTerms(topic: string): string[] {
  return [...new Set(contentTokens(topic))];
}

/** Term-coverage relevance in [0,1]. Title/snippet weighted above body; small rank prior. */
export function relevance(terms: string[], parts: { title?: string; snippet?: string; body?: string }, position = 0): number {
  if (terms.length === 0) return 0.5;
  const cov = (text: string | undefined) => {
    if (!text) return 0;
    const t = new Set(contentTokens(text));
    let hit = 0;
    for (const term of terms) if (t.has(term)) hit++;
    return hit / terms.length;
  };
  const head = Math.max(cov(parts.title), cov(`${parts.title ?? ""} ${parts.snippet ?? ""}`));
  const body = cov(parts.body?.slice(0, 20_000));
  const rank = 1 / (1 + position * 0.25);
  const score = parts.body ? 0.35 * head + 0.5 * body + 0.15 * rank : 0.75 * head + 0.25 * rank;
  return Math.round(Math.min(1, Math.max(0, score)) * 100) / 100;
}

export interface Candidate { url: string; relevance: number; quality: number; tracks: number }

/**
 * Choose which pages to scrape: highest (relevance, quality, cross-track support) first, but with a cap per
 * registrable domain so one publisher can't consume the whole budget. Pages below the relevance floor are skipped
 * because scraping irrelevant pages wastes credits.
 */
export function selectForScrape<T extends Candidate>(cands: T[], limit: number, opts: { minRelevance?: number; maxPerDomain?: number } = {}): T[] {
  const minRel = opts.minRelevance ?? 0.25;
  const perDomain = opts.maxPerDomain ?? 2;
  const ranked = cands
    .filter(c => c.relevance >= minRel)
    .map(c => ({ c, s: c.relevance * 0.55 + c.quality * 0.3 + Math.min(c.tracks, 3) * 0.05 }))
    .sort((a, b) => b.s - a.s);
  const counts = new Map<string, number>();
  const picked: T[] = [];
  for (const { c } of ranked) {
    if (picked.length >= limit) break;
    const d = registrableDomain(hostname(c.url));
    const n = counts.get(d) ?? 0;
    if (n >= perDomain) continue;
    counts.set(d, n + 1);
    picked.push(c);
  }
  return picked;
}
