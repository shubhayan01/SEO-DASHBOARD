// brightlocal.js — live BrightLocal integration for the dashboard.
//
// Pulls from your EXISTING BrightLocal reports (no extra per-request credit
// cost). BrightLocal's Google Business Profile report (/v4/gpw) already bundles
// everything we surface: local rankings, citation count + NAP consistency,
// review totals, domain authority, backlinks and GBP audit signals.
//
// Every fetcher returns data in the SAME shape mock.js produces
// (`data.brightlocal`), so the UI never needs to know whether a widget is live
// or sample. On ANY error it returns { available:false, error } and the server
// falls back to mock cleanly — a bad key or missing report can never break the
// dashboard.
//
// Config — one API key for the whole agency, set once in .env:
//   BRIGHTLOCAL_API_KEY=...
// Then map each client to its BrightLocal location (admin UI → "Connect data"):
//   client.brightlocal = { locationId, gbpReportId? }
// When no gbpReportId is stored we auto-pick the location's first GBP report.

const BASE = 'https://tools.brightlocal.com/seo-tools/api';

// BrightLocal is scoped PER TENANT (owner). The shared BRIGHTLOCAL_API_KEY
// belongs to the agency (emod) only; another tenant gets BrightLocal solely if
// it has its own key in BRIGHTLOCAL_API_KEY_<OWNER> (e.g. BRIGHTLOCAL_API_KEY_JWCLIENTS).
// So justwords / jwclients see no BrightLocal unless explicitly given a key.
export function brightlocalKeyFor(owner) {
  const o = String(owner || 'agency').toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  if (process.env['BRIGHTLOCAL_API_KEY_' + o]) return process.env['BRIGHTLOCAL_API_KEY_' + o];
  if (o === 'AGENCY') return process.env.BRIGHTLOCAL_API_KEY || '';
  return '';
}

/** True when the given tenant (owner) has a BrightLocal API key. Agency-only by default. */
export function brightlocalConfigured(owner) {
  return Boolean(brightlocalKeyFor(owner));
}

const round = (n) => Math.round(+n || 0);
const pct1 = (n) => +(+n || 0).toFixed(1);

// BrightLocal's current REST methods authenticate with the api-key alone (no
// sig/expires signature). Reading an already-run report costs no credits.
async function blGet(path, params = {}, key = process.env.BRIGHTLOCAL_API_KEY) {
  if (!key) throw new Error('No BrightLocal API key configured');
  const qs = new URLSearchParams({ 'api-key': key, ...params }).toString();
  const res = await fetch(`${BASE}${path}?${qs}`, { headers: { Accept: 'application/json' } });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`BrightLocal ${path} returned non-JSON (HTTP ${res.status}): ${text.slice(0, 160)}`);
  }
  if (!res.ok || json.success === false) {
    const msg = json?.errors ? JSON.stringify(json.errors) : `HTTP ${res.status}`;
    throw new Error(`BrightLocal ${path}: ${msg}`);
  }
  return json;
}

// Different BrightLocal responses wrap the payload differently and mix
// snake_case / kebab-case keys; these readers tolerate both.
const pickKey = (obj, ...keys) => {
  for (const k of keys) if (obj && obj[k] != null) return obj[k];
  return undefined;
};
const unwrap = (j) => j.results || j.response?.results || j.response || j;

// Find the first GBP report id for a location when none is stored.
async function firstGbpReportId(locationId, key) {
  const j = await blGet('/v4/gpw', { 'location-id': locationId }, key);
  const list = unwrap(j);
  const arr = Array.isArray(list) ? list : list.results || [];
  const first = arr.find((r) => pickKey(r, 'report_id', 'report-id'));
  return first ? pickKey(first, 'report_id', 'report-id') : null;
}

// List EVERY Google Business Profile report in the account (no location filter).
// Used by Sync to discover which BrightLocal reports exist and auto-map them to
// the agency's clients. The report_name is usually "Business Name, CODE", so we
// split off the business-name part for matching. Reading the list is free.
export async function listGbpReports(owner) {
  const key = brightlocalKeyFor(owner);
  if (!key) return { available: false, error: 'No BrightLocal API key for this tenant', reports: [] };
  try {
    const j = await blGet('/v4/gpw', {}, key);
    const list = unwrap(j);
    const arr = Array.isArray(list) ? list : list.results || [];
    const reports = arr
      .map((r) => {
        const reportId = pickKey(r, 'report_id', 'report-id');
        const locationId = pickKey(r, 'location_id', 'location-id');
        const rawName = pickKey(r, 'report_name', 'report-name') || '';
        // "Brooklyn Blvd Dental, BROOKLYNBLVD-55429" -> "Brooklyn Blvd Dental"
        const bizName = String(rawName).split(',')[0].trim() || rawName;
        return reportId ? { reportId, locationId, name: bizName, rawName } : null;
      })
      .filter(Boolean);
    return { available: true, reports };
  } catch (e) {
    return { available: false, error: e.message, reports: [] };
  }
}

export async function fetchBrightLocal(locationId, { gbpReportId, owner } = {}) {
  try {
    const key = brightlocalKeyFor(owner);
    if (!key) return { available: false, error: 'No BrightLocal API key for this tenant' };
    if (!locationId && !gbpReportId) return { available: false, error: 'No BrightLocal location configured' };
    const reportId = gbpReportId || (await firstGbpReportId(locationId, key));
    if (!reportId) return { available: false, error: 'No BrightLocal GBP report found for this location' };

    const j = await blGet(`/v4/gpw/${reportId}/results`, {}, key);
    const root = unwrap(j);
    const summary = root.summary || {};
    const urls = j.urls || root.urls || {};
    const num = (v) => (v != null && v !== '' ? round(v) : null);
    const rating = (v) => (v != null && v !== '' ? pct1(v) : null);

    // BrightLocal returns `keywords` as an OBJECT keyed by the search term. Each
    // term carries the client's local-pack rank (client_rank), the full top-10
    // competitor set, and NAP citation comparisons. (Older code treated it as an
    // array, found nothing, and fell back to sample data — hence "no rankings".)
    const kwObj = root.keywords && typeof root.keywords === 'object' && !Array.isArray(root.keywords) ? root.keywords : {};
    const mapCompetitor = (c) => ({
      name: pickKey(c, 'business_name', 'business-name') || '—',
      slot: pickKey(c, 'rank'), // A–J position in the local pack
      isClient: Boolean(pickKey(c, 'client_business', 'client-business')),
      domainAuthority: num(pickKey(c, 'domain_authority', 'domain-authority')),
      backlinks: num(c.backlinks),
      citations: num(pickKey(c, 'citations_count', 'citations-count')),
      reviews: num(pickKey(c, 'num_reviews', 'num-reviews')),
      rating: rating(pickKey(c, 'star_rating', 'star-rating')),
      photos: num(pickKey(c, 'num_photos', 'num-photos')),
      profileUrl: pickKey(c, 'profile_url', 'profile-url') || null,
      categories: Array.isArray(c.categories) ? c.categories : [],
    });
    const localRankings = Object.entries(kwObj).map(([term, e]) => {
      const raw = pickKey(e, 'client_rank', 'client-rank');
      const rank = raw == null || raw === '' ? null : +raw;
      const top10 = pickKey(e, 'top_10', 'top-10');
      return {
        keyword: term,
        rank,
        inTop3: rank != null && rank <= 3,
        inTop10: rank != null && rank <= 10,
        competitors: Array.isArray(top10) ? top10.map(mapCompetitor) : [],
      };
    });

    // Aggregate the unique local-pack competitors across every keyword (drop the
    // client's own listing), strongest first — a real "who's beating us" table.
    const compMap = new Map();
    for (const r of localRankings) {
      for (const c of r.competitors) {
        if (c.isClient) continue;
        const cur = compMap.get(c.name);
        if (!cur) compMap.set(c.name, { ...c, appearsFor: 1 });
        else cur.appearsFor++;
      }
    }
    const competitors = [...compMap.values()]
      .sort((a, b) => (b.appearsFor - a.appearsFor) || ((b.reviews || 0) - (a.reviews || 0)))
      .slice(0, 12);

    // NAP consistency: only compute a % if the comparison rows carry match flags.
    let napConsistency = null;
    const naps = Object.values(kwObj).flatMap((e) => pickKey(e, 'nap_comparison', 'nap-comparison') || []);
    const flagged = naps.filter((n) => n && ('match' in n || 'matches' in n || 'status' in n));
    if (flagged.length) {
      const matches = flagged.filter((n) => n.match === true || n.matches === true || n.status === 'match').length;
      napConsistency = pct1((matches / flagged.length) * 100);
    }

    const brightlocal = {
      hasData: true,
      businessName: pickKey(summary, 'business_name', 'business-name') || null,
      address: summary.address || null,
      telephone: summary.telephone || null,
      website: pickKey(summary, 'website_address', 'website-address', 'website') || null,
      profileUrl: pickKey(summary, 'profile_url', 'profile-url') || null,
      claimed: Boolean(summary.claimed),
      categories: Array.isArray(summary.categories) ? summary.categories : [],
      openingHours: Array.isArray(summary.opening_hours) ? summary.opening_hours : [],
      reviewContent: pickKey(summary, 'review_content', 'review-content') || null,
      domainAuthority: num(pickKey(summary, 'domain_authority', 'domain-authority')),
      backlinks: num(summary.backlinks),
      citations: {
        count: num(pickKey(summary, 'citations_count', 'citations-count')),
        possible: null,
        napConsistency,
      },
      reviews: {
        count: num(pickKey(summary, 'num_reviews', 'num-reviews')),
        avgRating: rating(pickKey(summary, 'star_rating', 'star-rating')),
      },
      photos: num(pickKey(summary, 'num_photos', 'num-photos')),
      localRankings,
      competitors,
      reportUrl: pickKey(urls, 'report_url', 'report-url') || null,
      wlReportUrl: pickKey(urls, 'wl_url', 'wl-url') || null,
      collectedAt: new Date().toISOString(),
    };

    return { available: true, brightlocal };
  } catch (e) {
    return { available: false, error: e.message };
  }
}
