// rank.js — live Google keyword-rank checker. ACCURATE-ONLY: every position is a
// real SERP lookup, never estimated.
//
// Provider order (best → fallback):
//   SERPER_API_KEY  → serper.dev   (reliable, proxied Google SERP API)
//   SERPAPI_KEY     → serpapi.com  (reliable)
//   (none)          → direct fetch of google.com/search + parse  — best effort,
//                     usually BLOCKED from datacenter/server IPs (consent wall /
//                     CAPTCHA). Fine for local use; set a key for production.
import * as cheerio from 'cheerio';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/125.0 Safari/537.36';

const host = (u) => {
  try { return new URL(/^https?:\/\//i.test(u) ? u : 'https://' + u).host.replace(/^www\./, '').toLowerCase(); }
  catch { return ''; }
};
// Does a result URL belong to the client's site? (exact host or a subdomain)
const sameSite = (resultUrl, siteHost) => {
  const h = host(resultUrl);
  return Boolean(h) && (h === siteHost || h.endsWith('.' + siteHost));
};

export function rankProvider() {
  if (process.env.SERPER_API_KEY) return 'serper';
  if (process.env.SERPAPI_KEY) return 'serpapi';
  return 'direct';
}

// --- providers: each returns an ordered array of { position, link } ---
async function serpViaSerper(keyword, { gl = 'us', hl = 'en', num = 100 }) {
  const res = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'X-API-KEY': process.env.SERPER_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: keyword, gl, hl, num }),
  });
  if (!res.ok) throw new Error(`serper HTTP ${res.status}`);
  const j = await res.json();
  return (j.organic || []).map((o) => ({ position: o.position, link: o.link }));
}

async function serpViaSerpapi(keyword, { gl = 'us', hl = 'en', num = 100 }) {
  const u = `https://serpapi.com/search.json?engine=google&q=${encodeURIComponent(keyword)}` +
    `&gl=${gl}&hl=${hl}&num=${num}&api_key=${process.env.SERPAPI_KEY}`;
  const res = await fetch(u);
  if (!res.ok) throw new Error(`serpapi HTTP ${res.status}`);
  const j = await res.json();
  return (j.organic_results || []).map((o) => ({ position: o.position, link: o.link }));
}

async function serpDirect(keyword, { gl = 'us', hl = 'en', num = 100 }) {
  const u = `https://www.google.com/search?q=${encodeURIComponent(keyword)}&num=${num}&gl=${gl}&hl=${hl}&pws=0`;
  const res = await fetch(u, { headers: { 'User-Agent': UA, 'Accept-Language': `${hl},en;q=0.8` } });
  const htmlText = await res.text();
  if (!res.ok) throw new Error(`google HTTP ${res.status}`);
  if (/\/sorry\/|consent\.google\.com|unusual traffic/i.test(htmlText)) {
    throw new Error('blocked by Google (consent/CAPTCHA) — set SERPER_API_KEY for reliable results');
  }
  const $ = cheerio.load(htmlText);
  const links = [];
  const seen = new Set();
  const push = (href) => {
    if (!href) return;
    let url = href;
    if (href.startsWith('/url?')) {
      try { url = new URL('https://www.google.com' + href).searchParams.get('q') || ''; } catch { url = ''; }
    }
    if (!/^https?:\/\//i.test(url)) return;
    const h = host(url);
    if (!h || /(^|\.)google\.|gstatic\.com|googleusercontent\.com|googleadservices\./.test(h)) return;
    if (seen.has(url)) return;
    seen.add(url);
    links.push({ position: links.length + 1, link: url });
  };
  // Prefer real result-heading anchors; fall back to any outbound anchor in order.
  $('a[href^="/url?q="], a[jsname] [href^="http"], div.yuRUbf > a[href], a[href^="http"]').each((_, el) => {
    push($(el).attr('href'));
  });
  return links;
}

// --- derive keywords straight from the website when none are supplied and there
// are no Search Console queries. We fetch the homepage and read the signals a site
// actually publishes about itself: <title>, meta keywords/description, and the
// H1/H2 headings. No guessing — only phrases the site itself uses.
const STOP = new Set(('a an and the or of to for in on with your you our we us this that these those is are be '
  + 'home welcome contact about services service best top get free more info new all').split(/\s+/));

function cleanPhrase(s) {
  return String(s || '')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/[|•·\-–—:,/()[\]{}"'’"“]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}
// Keep phrases that read like keywords: 1–5 words, mostly letters, not pure stopwords.
function keywordLike(p) {
  if (!p) return false;
  const words = p.split(' ').filter(Boolean);
  if (!words.length || words.length > 5) return false;
  if (p.length < 3 || p.length > 48) return false;
  if (!/[a-z]/.test(p)) return false;
  if (words.every((w) => STOP.has(w))) return false;
  return true;
}

export async function keywordsFromSite(siteUrl, max = 10) {
  const url = /^https?:\/\//i.test(siteUrl) ? siteUrl : 'https://' + siteUrl;
  let htmlText = '';
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en' }, redirect: 'follow' });
    if (!res.ok) throw new Error(`site HTTP ${res.status}`);
    htmlText = await res.text();
  } catch (e) {
    return { keywords: [], error: e.message };
  }
  const $ = cheerio.load(htmlText);
  const brand = cleanPhrase(host(url).split('.')[0]); // drop the brand token from phrases
  const candidates = [];
  const add = (raw, weight) => {
    const p = cleanPhrase(raw);
    if (keywordLike(p)) candidates.push({ p, weight });
  };

  // meta keywords (explicit, highest trust), then title, description, headings.
  const metaKw = $('meta[name="keywords"]').attr('content') || '';
  metaKw.split(',').forEach((k) => add(k, 5));
  const title = $('title').first().text() || '';
  title.split(/[|\-–—:]/).forEach((part) => add(part, 4));
  const desc = $('meta[name="description"]').attr('content') || '';
  desc.split(/[.,|•]/).forEach((part) => add(part, 2));
  $('h1, h2').slice(0, 20).each((_, el) => add($(el).text(), 3));

  // Rank by weight, drop ones that are just the brand name, dedupe.
  const seen = new Set();
  const picked = [];
  for (const c of candidates.sort((a, b) => b.weight - a.weight)) {
    if (c.p === brand || seen.has(c.p)) continue;
    seen.add(c.p);
    picked.push(c.p);
    if (picked.length >= max) break;
  }
  return { keywords: picked };
}

/**
 * Check this site's live Google rank for each keyword.
 * Returns { provider, results: [{ keyword, position|null, url|null, error? }], note? }.
 */
export async function checkRankings(siteUrl, keywords, opts = {}) {
  const provider = rankProvider();
  const siteHost = host(siteUrl);
  const run = provider === 'serper' ? serpViaSerper : provider === 'serpapi' ? serpViaSerpapi : serpDirect;
  const results = [];
  for (const kw of keywords) {
    try {
      const serp = await run(kw, opts);
      const hit = serp.find((r) => sameSite(r.link, siteHost));
      results.push({ keyword: kw, position: hit ? hit.position : null, url: hit ? hit.link : null });
    } catch (e) {
      results.push({ keyword: kw, position: null, url: null, error: e.message });
    }
    // Gentle spacing for the direct scraper to reduce the chance of a block.
    if (provider === 'direct') await new Promise((r) => setTimeout(r, 1200));
  }
  const note = provider === 'direct'
    ? 'Direct scrape (no SERP API key) — Google may block server requests; set SERPER_API_KEY for reliable results.'
    : null;
  return { provider, results, note };
}
