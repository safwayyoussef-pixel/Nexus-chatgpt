import { hostname, registrableDomain } from "./urls.js";
import type { SourceQuality, SourceType } from "./types.js";

const PRIMARY_HOSTS = /(^|\.)(arxiv\.org|doi\.org|pubmed\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov|nih\.gov|sec\.gov|who\.int|un\.org|europa\.eu|worldbank\.org|imf\.org|oecd\.org|ietf\.org|w3\.org|iso\.org|nist\.gov|rfc-editor\.org|nature\.com|science\.org|sciencedirect\.com|springer\.com|ieee\.org|acm\.org|plos\.org|jstor\.org|biorxiv\.org|medrxiv\.org|clinicaltrials\.gov|courtlistener\.com|congress\.gov|legislation\.gov\.uk|eur-lex\.europa\.eu|data\.gov)$/i;
const OFFICIAL_SUBDOMAIN = /^(docs|developer|developers|api|support|help|learn|newsroom|investors?|ir|press|research|blog\.research)\./i;
const REPUTABLE_NEWS = /(^|\.)(reuters\.com|apnews\.com|bbc\.com|bbc\.co\.uk|nytimes\.com|wsj\.com|ft\.com|bloomberg\.com|theguardian\.com|washingtonpost\.com|economist\.com|npr\.org|cnbc\.com|axios\.com|politico\.com|theverge\.com|arstechnica\.com|wired\.com|techcrunch\.com|technologyreview\.com|statnews\.com|propublica\.org|aljazeera\.com|dw\.com|france24\.com|nhk\.or\.jp|cbc\.ca|abc\.net\.au|scientificamerican\.com|newscientist\.com|wikipedia\.org|britannica\.com)$/i;
const COMMUNITY = /(^|\.)(reddit\.com|quora\.com|stackexchange\.com|stackoverflow\.com|news\.ycombinator\.com|x\.com|twitter\.com|facebook\.com|linkedin\.com|youtube\.com|tiktok\.com|discord\.com|t\.me|4chan\.org)$/i;
const OPINION_HOSTS = /(^|\.)(medium\.com|substack\.com|wordpress\.com|blogspot\.com|tumblr\.com|ghost\.io|hashnode\.dev|dev\.to|beehiiv\.com)$/i;

export function classifySource(url: string): { type: SourceType; reason: string } {
  const host = hostname(url);
  let path = "";
  try { path = new URL(url).pathname.toLowerCase(); } catch { /* ignore */ }
  if (!host) return { type: "unknown", reason: "unparseable URL" };
  if (/(^|\.)(gov|mil)(\.[a-z]{2})?$/.test(host) || /\.gov\.[a-z]{2}$/.test(host) || host.endsWith(".int"))
    return { type: "primary", reason: "government/intergovernmental domain" };
  if (PRIMARY_HOSTS.test(host)) return { type: "primary", reason: "journal, preprint, standards body, registry or official statistics host" };
  if (COMMUNITY.test(host)) return { type: "community", reason: "social/forum platform (anecdotal, unvetted)" };
  if (/\/(opinion|op-ed|editorial|column|commentary|perspectives?)\//.test(path)) return { type: "opinion", reason: "URL path indicates opinion/commentary" };
  if (OFFICIAL_SUBDOMAIN.test(host) || /\/(press|newsroom|investors?|docs|documentation|reference|specs?)\//.test(path))
    return { type: "primary", reason: "first-party documentation/press page (authoritative on its own facts, not neutral about itself)" };
  if (OPINION_HOSTS.test(host) || /\/(blog|posts?)\//.test(path)) return { type: "opinion", reason: "blog/self-publishing platform" };
  if (REPUTABLE_NEWS.test(host)) return { type: "secondary", reason: "established news/reference publisher" };
  if (/\.edu(\.[a-z]{2})?$/.test(host) || /\.ac\.[a-z]{2}$/.test(host)) return { type: "secondary", reason: "academic institution site (check whether it is a paper, course page or student page)" };
  return { type: "unknown", reason: "publisher not recognised; judge on content and citations" };
}

export interface QualityInput {
  url: string;
  type: SourceType;
  author?: string | undefined;
  publishedAt?: string | undefined;
  contentChars?: number | undefined;
  scraped: boolean;
  now?: number;
}

/** Heuristic indicators only. A high score means "looks established", never "is true". */
export function assessQuality(i: QualityInput): SourceQuality {
  const now = i.now ?? Date.now();
  const ind: string[] = [];
  let s = 0.35;
  const add = (d: number, why: string) => { s += d; ind.push((d >= 0 ? "+" : "") + d.toFixed(2) + " " + why); };
  if (i.type === "primary") add(0.25, "primary/official source");
  else if (i.type === "secondary") add(0.12, "established secondary publisher");
  else if (i.type === "community") add(-0.12, "community/social platform");
  else if (i.type === "opinion") add(-0.08, "opinion/self-published");
  if (i.url.startsWith("https://")) add(0.04, "served over HTTPS");
  if (i.author) add(0.07, "named author");
  if (i.publishedAt) {
    add(0.06, "has publication date");
    const ageYears = (now - Date.parse(i.publishedAt)) / (365.25 * 86_400_000);
    if (ageYears <= 1) add(0.05, "published within the last year");
    else if (ageYears > 5) add(-0.05, "older than 5 years (may be stale)");
  } else add(-0.03, "no publication date found");
  if (i.scraped && i.contentChars !== undefined) {
    if (i.contentChars >= 2_000) add(0.05, "substantial content");
    else if (i.contentChars < 400) add(-0.1, "very little readable content");
  }
  return { score: Math.round(Math.min(1, Math.max(0, s)) * 100) / 100, indicators: ind };
}

export { registrableDomain };
