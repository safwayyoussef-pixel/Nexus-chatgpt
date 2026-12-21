export type SourceType = "primary" | "secondary" | "opinion" | "community" | "unknown";

export interface SearchHit {
  url: string;
  title: string;
  snippet: string;
  position: number;           // 0-based rank returned by the provider
  publishedAt?: string;
  provider: string;
}

export interface ScrapedPage {
  url: string;
  finalUrl?: string;
  title?: string;
  markdown: string;
  description?: string;
  language?: string;
  author?: string;
  publishedAt?: string;
  modifiedAt?: string;
  siteName?: string;
  statusCode?: number;
  provider: string;
}

export interface SourceQuality {
  score: number;                    // 0..1 heuristic, NOT a truth score
  indicators: string[];             // human-readable reasons
}

/** A deduplicated source in a report. */
export interface Source {
  id: string;                       // s1, s2 …
  url: string;
  domain: string;
  title: string;
  snippet: string;
  type: SourceType;
  typeReason: string;
  quality: SourceQuality;
  relevance: number;                // 0..1
  publishedAt?: string;
  modifiedAt?: string;
  author?: string;
  siteName?: string;
  language?: string;
  tracks: string[];                 // which tracks surfaced it
  queries: string[];
  scraped: boolean;
  scrapeError?: string;
  excerpt?: string;                 // sanitized, bounded page text (untrusted)
  contentChars?: number;
  contentHash?: string;
  duplicateOf?: string;             // id of the source this is a near-duplicate of
  injectionWarnings: string[];
  provider: string;
  /** Internal bottom-k shingle sketch for near-duplicate detection (stripped from outputs). */
  sketch?: number[];
}

export interface Claim {
  id: string;
  text: string;
  sourceId: string;
  url: string;
  domain: string;
  trackId: string;
  /** Other tracks that independently surfaced the identical sentence from the same source. */
  alsoInTracks?: string[];
  hedged: boolean;                  // "may", "reportedly" …
  attributed: boolean;              // "according to X"
  numbers: string[];
  negated: boolean;
  score: number;
}

export interface ClaimCluster {
  id: string;
  representative: string;
  claimIds: string[];
  sourceIds: string[];
  domains: string[];
  independentSources: number;       // distinct domains, excluding exact-duplicate content
  primarySources: number;
  status: "corroborated" | "single-source" | "contested";
  note: string;
}

export interface Contradiction {
  id: string;
  kind: "numeric" | "negation";
  clusterId: string | undefined;
  a: { claimId: string; sourceId: string; text: string; url: string };
  b: { claimId: string; sourceId: string; text: string; url: string };
  detail: string;
  confidence: "low" | "medium";     // lexical heuristics never reach "high"
}

export interface UsageStats {
  searches: number;
  scrapes: number;
  retries: number;
  failures: number;
  estimatedCredits: number;
  cachedHits: number;
}

export interface ReportInput {
  topic: string;
  mode: "research" | "verify_claim";
  depth: "quick" | "standard" | "deep";
  tracks?: string[];
  focus?: string[];
  questions?: string[];
  claim?: string;
}

export interface TrackFinding { sourceId: string; url: string; title: string; type: SourceType; summary: string }
export interface SupportingEvidence { clusterId: string; claim: string; status: ClaimCluster["status"]; sources: Array<{ sourceId: string; url: string; type: SourceType }> }
export interface QueryOutcome { query: string; hits: number; cached: boolean; retries: number; provider?: string; fallbackUsed?: boolean; error?: string }

export interface TrackResult {
  trackId: string;
  name: string;
  objective: string;
  status: "completed" | "partial" | "failed";
  queries: QueryOutcome[];
  findings: TrackFinding[];
  importantClaims: Claim[];
  supportingEvidence: SupportingEvidence[];
  contradictoryEvidence: Contradiction[];
  sourceUrls: string[];
  unansweredQuestions: string[];
  confidenceLimitations: string[];
  errors: string[];
  usage: UsageStats;
  durationMs: number;
  /** Retryable provider errors that survived in-call retries; a re-run can fill these gaps. */
  retryableErrors: number;
  /** Set when the track hit a permanent provider fault (bad key, no credits) that retrying cannot fix. */
  fatal?: { kind: string; message: string };
  /** Internal: the full source/claim data the report builder merges. Stripped from per-track views. */
  sources: Source[];
  claims: Claim[];
}
