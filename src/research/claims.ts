import { contentTokens, extractNumbers, hasHedge, isAttributed, isNegated, splitSentences } from "./text.js";
import { REMOVED_MARKER } from "./sanitize.js";
import type { Claim } from "./types.js";

const ASSERTION = /\b(is|are|was|were|has|have|had|announced|released|launched|found|shows?|showed|reported|increased|decreased|rose|fell|grew|dropped|approved|banned|confirmed|estimated|reached|achieved|requires?|supports?|costs?|measured|according)\b/i;

export interface ClaimSource { id: string; url: string; domain: string; trackId: string; text: string }

/** Extract candidate factual claims (verbatim sentences). Extraction is lexical: it finds *candidates* for the
 * assistant to verify; it does not decide whether a claim is true. */
export function extractClaims(terms: string[], src: ClaimSource, max = 6): Omit<Claim, "id">[] {
  const scored: Array<{ s: string; score: number }> = [];
  for (const s of splitSentences(src.text)) {
    if (s.includes(REMOVED_MARKER)) continue;
    const toks = new Set(contentTokens(s));
    let hit = 0;
    for (const t of terms) if (toks.has(t)) hit++;
    const cov = terms.length ? hit / terms.length : 0.5;
    if (cov < 0.2) continue;
    const nums = extractNumbers(s);
    const assertive = ASSERTION.test(s);
    // Strongly topical sentences count even without a listed verb ("The panel degrades in humid conditions").
    if (!assertive && nums.length === 0 && cov < 0.5) continue;
    const score = cov * 0.5 + (nums.length ? 0.2 : 0) + (assertive ? 0.15 : 0) + (isAttributed(s) ? 0.1 : 0) - (hasHedge(s) ? 0.05 : 0) + (s.length >= 60 && s.length <= 260 ? 0.05 : 0);
    scored.push({ s, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const seen = new Set<string>();
  const out: Omit<Claim, "id">[] = [];
  for (const { s, score } of scored) {
    const key = s.toLowerCase().slice(0, 80);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      text: s.length > 360 ? s.slice(0, 359) + "…" : s,
      sourceId: src.id, url: src.url, domain: src.domain, trackId: src.trackId,
      hedged: hasHedge(s), attributed: isAttributed(s),
      numbers: extractNumbers(s).map(n => n.raw), negated: isNegated(s),
      score: Math.round(score * 100) / 100,
    });
    if (out.length >= max) break;
  }
  return out;
}
