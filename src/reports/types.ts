import type { Claim, ClaimCluster, Contradiction, ReportInput, Source, SourceType, TrackResult, UsageStats } from "../research/types.js";

export type TrackSummary = Omit<TrackResult, "sources" | "claims">;

export interface QuestionCoverage {
  question: string;
  covered: boolean;
  evidence: Array<{ sourceId: string; url: string; sentence: string }>;
}

export interface ResearchReport {
  schemaVersion: 3;
  topic: string;
  mode: ReportInput["mode"];
  depth: ReportInput["depth"];
  claim?: string;
  generatedAt: string;
  /** "partial" means at least one track failed or was cut short; read confidenceLimitations before relying on it. */
  outcome: "complete" | "partial";
  input: ReportInput;
  tracks: TrackSummary[];
  sources: Source[];
  claims: Claim[];
  clusters: ClaimCluster[];
  contradictions: Contradiction[];
  evidence: {
    corroborated: string[];            // cluster ids
    singleSource: string[];
    contested: string[];
    sourcesByType: Record<SourceType, number>;
  };
  questionCoverage: QuestionCoverage[];
  unansweredQuestions: string[];
  confidenceLimitations: string[];
  failedTracks: Array<{ trackId: string; status: string; errors: string[] }>;
  usage: UsageStats;
  guidance: string[];
}

export interface SynthesisFinding {
  statement: string;
  status: "confirmed" | "likely" | "uncertain" | "disputed" | "unsupported";
  confidence: "high" | "medium" | "low";
  sourceUrls: string[];
}
export interface SynthesisDisagreement {
  topic: string;
  positions: Array<{ claim: string; sourceUrls: string[] }>;
  assessment?: string;
}
export interface Synthesis {
  executiveSummary: string;
  findings: Array<string | SynthesisFinding>;
  disagreements: Array<string | SynthesisDisagreement>;
  limitations: string[];
  unansweredQuestions: string[];
  savedAt: string;
  generatedBy: "connected-ai-client";
  /** URLs the assistant cited that do NOT appear in the collected evidence. Saved, but flagged. */
  citationCheck: { citedUrls: number; unknownUrls: string[] };
}
