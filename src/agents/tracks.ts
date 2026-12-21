import type { Claim, Source, ReportInput } from "../research/types.js";

export type TrackId = "background" | "latest" | "perspectives" | "technical" | "verification" | "contradictory" | "practical";

export interface TrackSpec {
  id: TrackId;
  name: string;
  objective: string;
  templates: string[];                       // {topic} {year}
  recency?: "month" | "year";
  weight: number;                            // share of the page budget
  assess(sources: Source[], claims: Claim[], now: number): { unanswered: string[]; limitations: string[] };
}

const monthsAgo = (iso: string | undefined, now: number) => (iso ? (now - Date.parse(iso)) / (30.44 * 86_400_000) : Infinity);
const TECH = /\b(architecture|specification|protocol|algorithm|benchmark|implementation|api|latency|throughput|parameters?|method(ology)?|design|standard)\b/i;
const DISPUTE = /\b(controvers|disput|critic|myth|debunk|misconception|limitation|problem|however|nevertheless|challenge|concern|risk|flaw|fail)/i;
const PRACTICAL = /\b(how to|guide|steps?|cost|price|pricing|risk|best practice|checklist|implication|recommend|should)\b/i;

export const TRACKS: Record<TrackId, TrackSpec> = {
  background: {
    id: "background", name: "Background and foundations", weight: 1.2,
    objective: "Establish definitions, history, key concepts and baseline facts.",
    templates: ["{topic} overview explained", "{topic} history background origin", "{topic} key concepts definition"],
    assess: (src) => {
      const un: string[] = [], lim: string[] = [];
      if (!src.some(s => s.scraped && (s.type === "primary" || s.type === "secondary"))) un.push("No readable primary or established secondary source gave a baseline definition.");
      if (!src.length) lim.push("No sources found for foundational background.");
      return { unanswered: un, limitations: lim };
    },
  },
  latest: {
    id: "latest", name: "Latest developments", weight: 1, recency: "year",
    objective: "Find what changed recently: announcements, releases, new data.",
    templates: ["{topic} latest news {year}", "{topic} recent developments announcement update"],
    assess: (src, _c, now) => {
      const un: string[] = [], lim: string[] = [];
      const recent = src.filter(s => monthsAgo(s.publishedAt, now) <= 12);
      if (!recent.length) un.push("No source with a verifiable publication date in the last 12 months — recent developments may be missing.");
      const undated = src.filter(s => !s.publishedAt).length;
      if (src.length && undated / src.length > 0.5) lim.push(`${undated} of ${src.length} sources have no publication date, so recency cannot be confirmed.`);
      return { unanswered: un, limitations: lim };
    },
  },
  perspectives: {
    id: "perspectives", name: "Independent perspectives", weight: 1,
    objective: "Find independent analysis, expert commentary and viewpoints not originating from the subject itself.",
    templates: ["{topic} independent analysis", "{topic} expert review opinion"],
    assess: (src) => {
      const un: string[] = [], lim: string[] = [];
      const independent = new Set(src.filter(s => s.type !== "primary").map(s => s.domain));
      if (independent.size < 2) un.push("Fewer than two independent (non-first-party) publishers found; perspectives are thin.");
      if (src.length && src.every(s => s.type === "opinion" || s.type === "community")) lim.push("Only opinion/community sources found; these are viewpoints, not evidence.");
      return { unanswered: un, limitations: lim };
    },
  },
  technical: {
    id: "technical", name: "Technical investigation", weight: 1.2,
    objective: "Understand how it works: specifications, methods, data, benchmarks, implementation details.",
    templates: ["{topic} how it works technical details", "{topic} specification documentation architecture", "{topic} benchmark data methodology"],
    assess: (src) => {
      const un: string[] = [], lim: string[] = [];
      if (!src.some(s => s.scraped && TECH.test(`${s.title} ${s.excerpt ?? ""}`))) un.push("No scraped page contained substantive technical detail (specification, method or benchmark).");
      if (!src.some(s => s.type === "primary")) lim.push("No primary technical documentation located; details come from secondary descriptions.");
      return { unanswered: un, limitations: lim };
    },
  },
  verification: {
    id: "verification", name: "Evidence verification", weight: 1.3,
    objective: "Locate primary sources, original documents, datasets and official statements that can confirm or refute key claims.",
    templates: ["{topic} official statement primary source", "{topic} original study dataset report", "{topic} fact check evidence"],
    assess: (src) => {
      const un: string[] = [], lim: string[] = [];
      if (!src.some(s => s.type === "primary")) un.push("No primary or official source was found; key claims rest on secondary reporting.");
      if (!src.some(s => s.type === "primary" && s.scraped)) lim.push("Primary sources (if any) could not be read in full.");
      return { unanswered: un, limitations: lim };
    },
  },
  contradictory: {
    id: "contradictory", name: "Contradictory information", weight: 1,
    objective: "Actively look for disagreement: criticism, disputed claims, failures, myths and counter-evidence.",
    templates: ["{topic} controversy disputed claims criticism", "{topic} problems limitations failures", "{topic} debunked myths misconceptions"],
    assess: (src, _c) => {
      const un: string[] = [], lim: string[] = [];
      if (!src.some(s => DISPUTE.test(`${s.title} ${s.snippet} ${s.excerpt ?? ""}`))) un.push("No dissenting or critical material surfaced. Absence of criticism in search results is not evidence of consensus.");
      return { unanswered: un, limitations: lim };
    },
  },
  practical: {
    id: "practical", name: "Practical implications", weight: 0.8,
    objective: "Determine what this means in practice: costs, risks, how-to guidance, recommendations.",
    templates: ["{topic} practical implications guide", "{topic} cost risks best practices"],
    assess: (src) => {
      const un: string[] = [];
      if (!src.some(s => PRACTICAL.test(`${s.title} ${s.snippet} ${s.excerpt ?? ""}`))) un.push("No source gave concrete practical guidance (costs, steps or risks).");
      return { unanswered: un, limitations: [] };
    },
  },
};

const DEPTH_TRACKS: Record<ReportInput["depth"], TrackId[]> = {
  quick: ["background", "latest", "verification"],
  standard: ["background", "latest", "perspectives", "verification", "contradictory"],
  deep: ["background", "latest", "perspectives", "technical", "verification", "contradictory", "practical"],
};

export const ALL_TRACK_IDS = Object.keys(TRACKS) as TrackId[];

export function selectTracks(input: Pick<ReportInput, "depth" | "tracks" | "mode">): TrackSpec[] {
  if (input.mode === "verify_claim") return ["verification", "contradictory", "perspectives"].map(id => claimTrack(id as TrackId));
  const ids = input.tracks?.length ? input.tracks as TrackId[] : DEPTH_TRACKS[input.depth];
  return ids.map(id => TRACKS[id]);
}

/** Claim verification reuses three tracks with claim-specific query templates. */
function claimTrack(id: TrackId): TrackSpec {
  const base = TRACKS[id];
  const templates: Record<string, string[]> = {
    verification: ["{topic} evidence official source", "{topic} study data original report", "is it true {topic}"],
    contradictory: ["{topic} false debunked fact check", "{topic} disputed criticism counterevidence"],
    perspectives: ["{topic} analysis expert opinion"],
  };
  return { ...base, templates: templates[id] ?? base.templates };
}

/** Allocate the query and page budgets across tracks. Every track gets at least one query. */
export function allocate(specs: TrackSpec[], maxQueries: number, maxPages: number): Map<TrackId, { queries: number; pages: number }> {
  const out = new Map<TrackId, { queries: number; pages: number }>();
  const n = specs.length;
  const totalWeight = specs.reduce((a, s) => a + s.weight, 0);
  for (const s of specs) {
    const q = Math.max(1, Math.min(s.templates.length + 1, Math.floor((maxQueries * s.weight) / totalWeight)));
    const p = maxPages === 0 ? 0 : Math.max(1, Math.ceil(((maxPages * s.weight) / totalWeight) * 1.4));
    out.set(s.id, { queries: q, pages: p });
  }
  void n;
  return out;
}
