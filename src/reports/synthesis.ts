import { z } from "zod";
import { nowIso } from "../core/util.js";
import { normalizeUrl } from "../research/urls.js";
import type { ResearchReport, Synthesis } from "./types.js";

const url = z.string().url().max(2000);
const finding = z.union([
  z.string().min(3).max(2000),
  z.object({
    statement: z.string().min(3).max(2000),
    status: z.enum(["confirmed", "likely", "uncertain", "disputed", "unsupported"]).default("uncertain"),
    confidence: z.enum(["high", "medium", "low"]).default("medium"),
    sourceUrls: z.array(url).max(20).default([]),
  }),
]);
const disagreement = z.union([
  z.string().min(3).max(2000),
  z.object({
    topic: z.string().min(3).max(500),
    positions: z.array(z.object({ claim: z.string().min(3).max(1500), sourceUrls: z.array(url).max(20).default([]) })).min(1).max(8),
    assessment: z.string().max(1500).optional(),
  }),
]);

export const synthesisInputSchema = z.object({
  executiveSummary: z.string().min(10).max(8000),
  findings: z.array(finding).min(1).max(60),
  disagreements: z.array(disagreement).max(30).default([]),
  limitations: z.array(z.string().max(1000)).max(30).default([]),
  unansweredQuestions: z.array(z.string().max(1000)).max(30).default([]),
});
export type SynthesisInput = z.infer<typeof synthesisInputSchema>;

/** Validate the assistant's synthesis and check its citations against the collected evidence. */
export function buildSynthesis(input: SynthesisInput, report: Pick<ResearchReport, "sources"> | undefined): Synthesis {
  const known = new Set((report?.sources ?? []).map(s => normalizeUrl(s.url)));
  const cited: string[] = [];
  for (const f of input.findings) if (typeof f !== "string") cited.push(...f.sourceUrls);
  for (const d of input.disagreements) if (typeof d !== "string") for (const p of d.positions) cited.push(...p.sourceUrls);
  const unknown = [...new Set(cited.filter(u => !known.has(normalizeUrl(u))))];
  return {
    executiveSummary: input.executiveSummary, findings: input.findings, disagreements: input.disagreements,
    limitations: input.limitations, unansweredQuestions: input.unansweredQuestions,
    savedAt: nowIso(), generatedBy: "connected-ai-client",
    citationCheck: { citedUrls: new Set(cited.map(normalizeUrl)).size, unknownUrls: unknown },
  };
}
