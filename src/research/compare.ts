import { containment, contentTokens, extractNumbers, jaccard } from "./text.js";
import { registrableDomain } from "./urls.js";
import type { Claim, ClaimCluster, Contradiction, Source } from "./types.js";

export interface Comparison { clusters: ClaimCluster[]; contradictions: Contradiction[] }

const MAX_CLAIMS = 400;
const MAX_CONTRADICTIONS = 40;

function numbersConflict(a: string, b: string): string | undefined {
  const A = extractNumbers(a), B = extractNumbers(b);
  if (!A.length || !B.length) return undefined;
  // If any pair agrees closely, treat the claims as consistent.
  const agree = A.some(x => B.some(y => x.unit === y.unit && (x.value === y.value || Math.abs(x.value - y.value) / Math.max(Math.abs(x.value), Math.abs(y.value), 1e-9) <= 0.05)));
  if (agree) return undefined;
  const comparable = A.flatMap(x => B.filter(y => x.unit === y.unit).map(y => [x, y] as const));
  if (!comparable.length) return undefined;
  const [x, y] = comparable.sort((p, q) => Math.abs(p[0].value - p[1].value) - Math.abs(q[0].value - q[1].value))[0]!;
  const rel = Math.abs(x.value - y.value) / Math.max(Math.abs(x.value), Math.abs(y.value), 1e-9);
  if (x.unit !== "year" && rel < 0.1) return undefined;
  return `"${x.raw}" vs "${y.raw}"`;
}

/**
 * Cluster similar claims and flag lexical contradictions. This is a *screening* step:
 * it surfaces candidates for the assistant to read; it cannot establish truth or semantics.
 * Repetition across sites is reported as such and never promoted to "verified".
 */
export function compareClaims(claims: Claim[], sources: Source[]): Comparison {
  const srcById = new Map(sources.map(s => [s.id, s]));
  const use = [...claims].sort((a, b) => b.score - a.score).slice(0, MAX_CLAIMS);
  const toks = new Map<string, string[]>(use.map(c => [c.id, contentTokens(c.text)]));

  // 1. greedy clustering
  const clusters: Array<{ rep: Claim; members: Claim[]; repTok: string[] }> = [];
  for (const c of use) {
    const t = toks.get(c.id)!;
    let best: (typeof clusters)[number] | undefined;
    let bestSim = 0;
    for (const cl of clusters) {
      const sim = Math.max(jaccard(cl.repTok, t), t.length <= 8 ? containment(t, cl.repTok) * 0.8 : 0);
      if (sim > bestSim) { bestSim = sim; best = cl; }
    }
    if (best && bestSim >= 0.45) best.members.push(c);
    else clusters.push({ rep: c, members: [c], repTok: t });
  }

  // 2. contradictions between claims from different sources
  const contradictions: Contradiction[] = [];
  const seenPairs = new Set<string>();
  const clusterOf = new Map<string, number>();
  clusters.forEach((cl, i) => cl.members.forEach(m => clusterOf.set(m.id, i)));
  outer: for (let i = 0; i < use.length; i++) {
    for (let j = i + 1; j < use.length; j++) {
      const a = use[i]!, b = use[j]!;
      if (a.sourceId === b.sourceId) continue;
      // A mirrored copy of a page adds no independent contradiction; the original's claim already represents it.
      if (srcById.get(a.sourceId)?.duplicateOf || srcById.get(b.sourceId)?.duplicateOf) continue;
      const sim = jaccard(toks.get(a.id)!, toks.get(b.id)!);
      if (sim < 0.35) continue;
      const key = [a.id, b.id].sort().join("|");
      if (seenPairs.has(key)) continue;
      let kind: Contradiction["kind"] | undefined;
      let detail = "";
      if (a.negated !== b.negated && sim >= 0.5) {
        kind = "negation";
        detail = "One claim asserts what the other negates while describing the same subject.";
      } else {
        const nc = numbersConflict(a.text, b.text);
        if (nc && sim >= 0.4) { kind = "numeric"; detail = `Different figures for what looks like the same quantity: ${nc}.`; }
      }
      if (!kind) continue;
      seenPairs.add(key);
      const ci = clusterOf.get(a.id);
      contradictions.push({
        id: `x${contradictions.length + 1}`, kind,
        clusterId: ci !== undefined && ci === clusterOf.get(b.id) ? `c${ci + 1}` : undefined,
        a: { claimId: a.id, sourceId: a.sourceId, text: a.text, url: a.url },
        b: { claimId: b.id, sourceId: b.sourceId, text: b.text, url: b.url },
        detail, confidence: sim >= 0.65 ? "medium" : "low",
      });
      if (contradictions.length >= MAX_CONTRADICTIONS) break outer;
    }
  }

  // 3. cluster summaries
  const contestedClaimIds = new Set(contradictions.flatMap(x => [x.a.claimId, x.b.claimId]));
  const out: ClaimCluster[] = clusters.map((cl, i) => {
    const sourceIds = [...new Set(cl.members.map(m => m.sourceId))];
    const independent = new Set<string>();
    for (const sid of sourceIds) {
      const s = srcById.get(sid);
      if (s && !s.duplicateOf) independent.add(registrableDomain(s.domain));
    }
    const primary = sourceIds.filter(id => srcById.get(id)?.type === "primary").length;
    const contested = cl.members.some(m => contestedClaimIds.has(m.id));
    const status: ClaimCluster["status"] = contested ? "contested" : independent.size >= 2 ? "corroborated" : "single-source";
    const note =
      status === "contested" ? "Sources disagree on this point; read both sides before concluding."
      : status === "corroborated" ? `Stated by ${independent.size} independent domains${primary ? ` (${primary} primary)` : " (none primary)"}. Repetition is not proof: sites often cite one upstream source.`
      : "Only one independent source states this; treat as unconfirmed.";
    return {
      id: `c${i + 1}`, representative: cl.rep.text, claimIds: cl.members.map(m => m.id), sourceIds,
      domains: [...new Set(cl.members.map(m => m.domain))], independentSources: independent.size, primarySources: primary, status, note,
    };
  });
  return { clusters: out, contradictions };
}
