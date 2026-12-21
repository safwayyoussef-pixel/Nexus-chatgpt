const TRACKING = /^(utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid|ref|ref_src|cmpid|igshid|spm|_hsenc|_hsmi|mkt_tok)$/i;
const MULTI_TLD = new Set(["co.uk", "org.uk", "gov.uk", "ac.uk", "com.au", "net.au", "org.au", "gov.au", "edu.au", "co.jp", "co.nz", "co.in", "com.br", "com.cn", "com.mx", "co.za"]);

export function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
    u.searchParams.sort();
    let p = u.pathname.replace(/\/{2,}/g, "/");
    if (p.length > 1) p = p.replace(/\/+$/, "");
    u.pathname = p;
    if ((u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443")) u.port = "";
    return u.protocol + "//" + u.host + u.pathname + (u.search || "");
  } catch {
    return raw.trim();
  }
}

export function hostname(raw: string): string {
  try { return new URL(raw).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; }
}

/** Approximate registrable domain (handles common multi-part TLDs; not a full public-suffix list). */
export function registrableDomain(host: string): string {
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) return host;
  const last2 = parts.slice(-2).join(".");
  return MULTI_TLD.has(last2) ? parts.slice(-3).join(".") : last2;
}

/** URLs worth scraping: http(s) only, not obviously binary. Private/loopback targets are rejected (SSRF guard). */
export function isScrapableUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (!/^https?:$/.test(u.protocol)) return false;
  if (u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || h === "::1" || h === "[::1]") return false;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)) return false;
  if (/\.(jpg|jpeg|png|gif|webp|svg|mp4|mp3|zip|gz|exe|dmg|iso)$/i.test(u.pathname)) return false;
  return true;
}

/** Shingle set (word 4-grams) for near-duplicate content detection. */
export function shingles(text: string, n = 4, limit = 400): Set<string> {
  const w = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const out = new Set<string>();
  for (let i = 0; i + n <= w.length && out.size < limit; i++) out.add(w.slice(i, i + n).join(" "));
  return out;
}
