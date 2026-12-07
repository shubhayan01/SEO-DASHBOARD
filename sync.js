// sync.js — the "sync" action behind the dashboard button / typed command.
//
// ACCURATE-ONLY. Nothing here is estimated or fabricated. Two real phases:
//   PHASE A (Google): ask Google which Search Console sites + GA4 properties the
//                     service account can actually see, match them to clients by
//                     domain (then name), write gscSiteUrl / ga4PropertyId, and
//                     cache a real snapshot (GSC/GA4/GBP/CrUX) so the portfolio
//                     shows genuine numbers too.
//   PHASE BL (BrightLocal): map each client to its BrightLocal report and cache a
//                     live local-SEO snapshot.
//
// A site the account can't reach is left empty — the UI shows an honest
// "not connected" state instead of any guessed or sample figure.

import {
  googleConfigured, listSearchConsoleSites, listGA4Properties,
  fetchSearchConsole, fetchGA4, fetchGBP, fetchCrux,
} from './google.js';
import { brightlocalConfigured, listGbpReports, fetchBrightLocal } from './brightlocal.js';

// ---- matching helpers (kept consistent with gsc-ga4-discover.js) ----
const host = (u) => {
  try { return new URL(/^https?:\/\//i.test(u) ? u : 'https://' + u).host.replace(/^www\./, '').toLowerCase(); }
  catch { return ''; }
};
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const gscHost = (siteUrl) =>
  siteUrl.startsWith('sc-domain:') ? siteUrl.slice('sc-domain:'.length).replace(/^www\./, '').toLowerCase() : host(siteUrl);

// A client may be a single site or a group with sites[]. Return the list of
// { getGoogle, setGoogle, url, name } targets to resolve, so both shapes work.
function targetsOf(client) {
  if (Array.isArray(client.sites) && client.sites.length) {
    return client.sites.map((s) => ({
      url: s.url, name: s.name,
      get: () => (s.google = s.google || {}),
      hasReal: () => Boolean(s.google?.gscSiteUrl || s.google?.ga4PropertyId),
      setSnapshot: (snap) => { if (snap) s.liveSnapshot = snap; else delete s.liveSnapshot; },
      getBl: () => (s.brightlocal = s.brightlocal || {}),
      hasBl: () => Boolean(s.brightlocal?.locationId || s.brightlocal?.gbpReportId),
      setBl: (bl) => { s.brightlocal = { ...(s.brightlocal || {}), ...bl }; },
    }));
  }
  return [{
    url: client.url, name: client.name,
    get: () => (client.google = client.google || {}),
    hasReal: () => Boolean(client.google?.gscSiteUrl || client.google?.ga4PropertyId),
    setSnapshot: (snap) => { if (snap) client.liveSnapshot = snap; else delete client.liveSnapshot; },
    getBl: () => (client.brightlocal = client.brightlocal || {}),
    hasBl: () => Boolean(client.brightlocal?.locationId || client.brightlocal?.gbpReportId),
    setBl: (bl) => { client.brightlocal = { ...(client.brightlocal || {}), ...bl }; },
  }];
}

function matchGsc(sites, url) {
  const h = host(url);
  return sites.find((s) => gscHost(s.siteUrl) === h) || null;
}
function matchGa4(props, url, name) {
  const h = host(url), n = norm(name);
  return props.find((p) => host(p.name) && host(p.name) === h)
    || props.find((p) => norm(p.name) === n)
    || props.find((p) => n && (norm(p.name).includes(n) || n.includes(norm(p.name))))
    || null;
}

// Candidate BrightLocal reports for a client: same (normalized) business name,
// or one name contained in the other. Returns all candidates so the caller can
// break ties by website host when a brand has several GBP locations.
function matchBlReports(reports, name) {
  const n = norm(name);
  if (!n) return [];
  const exact = reports.filter((r) => norm(r.name) === n);
  if (exact.length) return exact;
  return reports.filter((r) => {
    const rn = norm(r.name);
    return rn && (rn.includes(n) || n.includes(rn));
  });
}

export function syncReadiness(owner) {
  return {
    googleConfigured: googleConfigured(),
    brightlocalConfigured: brightlocalConfigured(owner),
  };
}

/**
 * Run a full sync. `read`/`write` operate on the clients file; we re-read at the
 * start and write once at the end so a concurrent edit isn't clobbered mid-run.
 * Returns a detailed, honest report of what happened.
 */
export async function runSync({ read, write, clientsFile, owner = null }) {
  const startedAt = new Date().toISOString();
  const report = {
    startedAt, finishedAt: null,
    googleConfigured: googleConfigured(),
    brightlocalConfigured: brightlocalConfigured(owner),
    // Phase A maps GSC/GA4 AND caches a real snapshot per connected client so the
    // portfolio shows real numbers (never estimates or synthetic data).
    phaseA: { gscMatched: 0, ga4Matched: 0, snapshots: 0, details: [], skipped: null },
    phaseBL: { mapped: 0, fetched: 0, unmatched: 0, failed: 0, details: [], skipped: null },
  };

  const clients = read(clientsFile);
  // When an owner is given, only that tenant's clients are touched (the whole
  // file is still written back, so other tenants are left exactly as they were).
  const scoped = owner ? clients.filter((c) => (c.owner || 'agency') === owner) : clients;

  // ---------- PHASE A: real GSC/GA4 discovery + mapping ----------
  if (!googleConfigured()) {
    report.phaseA.skipped = 'Google service account not configured — no real data to map.';
  } else {
    const [gscSites, ga4Props] = await Promise.all([listSearchConsoleSites(), listGA4Properties()]);
    for (const client of scoped) {
      for (const t of targetsOf(client)) {
        const g = t.get();
        if (!g.gscSiteUrl) {
          const m = matchGsc(gscSites, t.url);
          if (m) { g.gscSiteUrl = m.siteUrl; report.phaseA.gscMatched++;
            report.phaseA.details.push({ client: t.name, type: 'gsc', mapped: m.siteUrl }); }
        }
        if (!g.ga4PropertyId) {
          const m = matchGa4(ga4Props, t.url, t.name);
          if (m) { g.ga4PropertyId = m.id; report.phaseA.ga4Matched++;
            report.phaseA.details.push({ client: t.name, type: 'ga4', mapped: `${m.id} (${m.name})` }); }
        }
        // Cache a REAL snapshot (GSC/GA4/GBP/CrUX) so the portfolio table and KPI
        // totals show genuine numbers. Each fetcher returns {available:false} when
        // the account can't be reached — we store only what actually came back.
        const snap = { collectedAt: new Date().toISOString() };
        const snapJobs = [];
        if (g.gscSiteUrl) snapJobs.push(fetchSearchConsole(g.gscSiteUrl).then((r) => {
          if (r.available) snap.gsc = { clicks: r.searchConsole.clicks, impressions: r.searchConsole.impressions,
            avgPosition: r.searchConsole.avgPosition, keywords: (r.keywordRankings || []).length || null }; }));
        if (g.ga4PropertyId) snapJobs.push(fetchGA4(g.ga4PropertyId).then((r) => {
          if (r.available) snap.ga4 = { sessions: r.ga4.sessions, users: r.ga4.users, conversions: r.ga4.conversions,
            organic: r.overview?.organicTraffic ?? null }; }));
        if (g.gbpLocationId) snapJobs.push(fetchGBP(g.gbpLocationId, { accountId: g.gbpAccountId }).then((r) => {
          if (r.available) snap.gbp = { reach: r.gbp.reach?.total ?? null, actions: r.gbp.actions?.total ?? null }; }));
        if (t.url) snapJobs.push(fetchCrux(t.url).then((r) => { if (r.available) snap.crux = { passRate: r.crux.passRate }; }));
        if (snapJobs.length) {
          await Promise.allSettled(snapJobs);
          if (snap.gsc || snap.ga4 || snap.gbp || snap.crux) {
            t.setSnapshot(snap); report.phaseA.snapshots++;
          } else {
            t.setSnapshot(null); // nothing reachable — clear any stale snapshot
          }
        }
      }
    }
  }

  // ---------- PHASE BL: BrightLocal — map every client to its GBP report ----------
  // One agency API key sees every client's BrightLocal report. We list them all,
  // auto-map each to a client by business name (website host breaks ties when a
  // brand has several locations), store the mapping so report views pull live
  // local-SEO data, and cache a snapshot so the portfolio shows live numbers too.
  if (!brightlocalConfigured(owner)) {
    report.phaseBL.skipped = 'BrightLocal is not enabled for this tenant.';
  } else {
    const listed = await listGbpReports(owner);
    if (!listed.available) {
      report.phaseBL.skipped = 'Could not list BrightLocal reports: ' + listed.error;
    } else {
      const reports = listed.reports;
      const resultsCache = new Map(); // reportId -> fetchBrightLocal result
      const getResults = async (locationId, reportId) => {
        if (!resultsCache.has(reportId)) resultsCache.set(reportId, await fetchBrightLocal(locationId, { gbpReportId: reportId, owner }));
        return resultsCache.get(reportId);
      };
      const snapshotFrom = (b) => ({
        // flat summary (portfolio table + quick KPIs)
        reviews: b.reviews?.count ?? null,
        avgRating: b.reviews?.avgRating ?? null,
        citations: b.citations?.count ?? null,
        napConsistency: b.citations?.napConsistency ?? null,
        domainAuthority: b.domainAuthority ?? null,
        backlinks: b.backlinks ?? null,
        photos: b.photos ?? null,
        top3: Array.isArray(b.localRankings) ? b.localRankings.filter((k) => k.inTop3).length : null,
        top10: Array.isArray(b.localRankings) ? b.localRankings.filter((k) => k.inTop10).length : null,
        reportUrl: b.reportUrl ?? null,
        wlReportUrl: b.wlReportUrl ?? null,
        // business info
        businessName: b.businessName ?? null,
        address: b.address ?? null,
        telephone: b.telephone ?? null,
        website: b.website ?? null,
        profileUrl: b.profileUrl ?? null,
        claimed: b.claimed ?? null,
        categories: Array.isArray(b.categories) ? b.categories : [],
        openingHours: Array.isArray(b.openingHours) ? b.openingHours : [],
        reviewContent: b.reviewContent ?? null,
        // full real rankings + competitors (so even the free-tier live site,
        // served from this seed data, shows everything without a live call)
        localRankings: Array.isArray(b.localRankings) ? b.localRankings : [],
        competitors: Array.isArray(b.competitors) ? b.competitors : [],
        collectedAt: new Date().toISOString(),
      });
      // Commit a chosen report onto a target: store the mapping, enable the
      // BrightLocal connector on its client so the Local SEO card renders, and
      // cache the live snapshot when its results came back.
      const applyMapping = async (client, t, chosen) => {
        t.setBl({ locationId: String(chosen.locationId || ''), gbpReportId: String(chosen.reportId || '') });
        client.connectors = client.connectors || {};
        client.connectors.brightlocal = true;
        report.phaseBL.mapped++;
        const r = await getResults(chosen.locationId, chosen.reportId);
        if (r.available) {
          t.setBl({ snapshot: snapshotFrom(r.brightlocal) });
          report.phaseBL.fetched++;
          report.phaseBL.details.push({ client: t.name, report: chosen.rawName, reportId: chosen.reportId, reviews: r.brightlocal.reviews?.count, rating: r.brightlocal.reviews?.avgRating });
        } else {
          report.phaseBL.failed++;
          report.phaseBL.details.push({ client: t.name, report: chosen.rawName, reportId: chosen.reportId, error: r.error });
        }
      };

      // Pass 1 — match by business name (website host breaks ties among a brand's
      // multiple locations). Collect anything still unmatched for pass 2.
      const unresolved = [];
      for (const client of scoped) {
        for (const t of targetsOf(client)) {
          if (t.hasBl()) continue; // keep an existing mapping stable on re-sync
          const candidates = matchBlReports(reports, t.name);
          if (!candidates.length) { unresolved.push({ client, t }); continue; }
          let chosen = candidates[0];
          if (candidates.length > 1) {
            const h = host(t.url);
            for (const c of candidates) {
              const r = await getResults(c.locationId, c.reportId);
              if (r.available && host(r.brightlocal.website) === h) { chosen = c; break; }
            }
          }
          await applyMapping(client, t, chosen);
        }
      }

      // Pass 2 — website-host fallback for clients whose name didn't match any
      // report (e.g. "IMIT" vs report "Imagine IT", or a typo'd client name).
      // We read each remaining report's results (free) to learn its website and
      // match on host. Only runs when something is still unresolved.
      if (unresolved.length) {
        const chosenIds = new Set(scoped.flatMap((c) => targetsOf(c)).map((t) => t.getBl().gbpReportId).filter(Boolean));
        const remaining = reports.filter((r) => !chosenIds.has(String(r.reportId)));
        const byHost = new Map();
        await Promise.all(remaining.map(async (rep) => {
          const r = await getResults(rep.locationId, rep.reportId);
          if (r.available) { const h = host(r.brightlocal.website); if (h && !byHost.has(h)) byHost.set(h, rep); }
        }));
        for (const { client, t } of unresolved) {
          const rep = byHost.get(host(t.url));
          if (rep) { await applyMapping(client, t, rep); }
          else { report.phaseBL.unmatched++; report.phaseBL.details.push({ client: t.name, status: 'no BrightLocal report' }); }
        }
      }
    }
  }

  // Accurate-only: there is no estimate or synthetic phase. Clients the account
  // can't reach stay empty (the UI shows an honest "not connected" state) rather
  // than being filled with guessed or fabricated numbers.

  // Persist everything we learned (re-read + merge would be overkill here; the
  // sync is admin-triggered and single-flighted by the caller).
  write(clientsFile, clients);
  report.finishedAt = new Date().toISOString();
  return report;
}
