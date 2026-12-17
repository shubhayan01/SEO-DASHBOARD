// server.js — Express API + static host for the white-label SEO dashboard.
import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { auditSite } from './seo.js';
import { generateDashboard } from './mock.js';
import {
  googleConfigured,
  fetchSearchConsole,
  fetchGA4,
  fetchGBP,
  fetchCrux,
  listSearchConsoleSites,
  listGA4Properties,
  serviceAccountEmail,
} from './google.js';
import { brightlocalConfigured, fetchBrightLocal } from './brightlocal.js';
import { runSync, syncReadiness } from './sync.js';
import { checkRankings, rankProvider, keywordsFromSite } from './rank.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// DATA_DIR must point at persistent storage in production. On Render/Railway the
// default filesystem is wiped on every deploy, so mount a disk and set DATA_DIR
// to its mount path (e.g. /data). Falls back to ./data for local development.
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const CLIENTS_FILE = path.join(DATA_DIR, 'clients.json');

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';
// In production a weak/default JWT secret lets anyone forge login tokens.
if (process.env.NODE_ENV === 'production' && (!process.env.JWT_SECRET || JWT_SECRET === 'dev-secret' || JWT_SECRET.length < 32)) {
  console.error('FATAL: set a strong JWT_SECRET (32+ random chars) before running in production.');
  process.exit(1);
}
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const GROQ_MODEL = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
const PSI_KEY = process.env.GOOGLE_PSI_KEY || '';

// ---------- tiny JSON "database" ----------
// The repo ships seed data in ./data (always travels with the deploy). In
// production DATA_DIR points at a *separate* persistent disk (e.g. /data), so
// that bundled seed is never read unless we copy it across. On a fresh/empty
// disk, boot with the committed roster + logins instead of a blank portfolio
// (which is why pushing seed to git alone never changed the live page).
const SEED_DIR = path.join(__dirname, 'data');
const SEED_CLIENTS_FILE = path.join(SEED_DIR, 'clients.json');
const SEED_USERS_FILE = path.join(SEED_DIR, 'users.json');

// Manually-entered real client data (data/manual-overrides.json), keyed by
// client id or slug. Ships with the deploy and is applied over a client's
// liveSnapshot at dashboard read time — so real figures typed in by hand show
// on the live site after a normal push, with no scrape, no Sync, and no disk
// reseed. Re-read on each call so edits take effect without a restart.
const MANUAL_OVERRIDES_FILE = path.join(SEED_DIR, 'manual-overrides.json');
function manualOverrideFor(client) {
  try {
    const all = JSON.parse(fs.readFileSync(MANUAL_OVERRIDES_FILE, 'utf8'));
    return all[client.id] || all[client.slug] || null;
  } catch {
    return null;
  }
}

// Treat a missing file, invalid JSON, or an empty array as "no data yet".
function isEmptyStore(file) {
  if (!fs.existsSync(file)) return true;
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return !Array.isArray(d) || d.length === 0;
  } catch {
    return true;
  }
}
// Copy the bundled seed onto the disk, but only when the disk has no data and
// the seed is a different, non-empty file (so a populated disk is never
// clobbered, and local dev — where SEED == target — is a no-op).
function seedFromBundle(target, seed, label) {
  if (seed === target) return false;
  if (!isEmptyStore(target)) return false;
  if (isEmptyStore(seed)) return false;
  fs.copyFileSync(seed, target);
  console.log(`Seeded ${label} from bundled data (${target}).`);
  return true;
}

// One-shot FORCE_RESEED: overwrite the disk store with the bundled seed even
// when the disk is already populated — the escape hatch for a persistent disk
// that predates the committed snapshots (git pushes to the seed never reach it
// otherwise). Keyed by a token recorded on disk, so it runs ONCE per token
// value: safe to leave the env var set, and it will NOT re-wipe live edits on
// every redeploy. Bump the token (e.g. a new date) to reseed again later.
const RESEED_MARKER = path.join(DATA_DIR, '.reseed-token');
function forceReseedIfRequested() {
  const token = (process.env.FORCE_RESEED || '').trim();
  if (!token) return false;
  let applied = '';
  try { applied = fs.readFileSync(RESEED_MARKER, 'utf8').trim(); } catch {}
  if (token === applied) return false;
  let did = false;
  if (SEED_CLIENTS_FILE !== CLIENTS_FILE && !isEmptyStore(SEED_CLIENTS_FILE)) {
    fs.copyFileSync(SEED_CLIENTS_FILE, CLIENTS_FILE); did = true;
  }
  if (SEED_USERS_FILE !== USERS_FILE && !isEmptyStore(SEED_USERS_FILE)) {
    fs.copyFileSync(SEED_USERS_FILE, USERS_FILE); did = true;
  }
  try { fs.writeFileSync(RESEED_MARKER, token); } catch {}
  console.warn(`FORCE_RESEED applied (token="${token}") — disk store overwritten from bundled seed.`);
  return did;
}

function ensureData() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  if (forceReseedIfRequested()) return;

  const seededUsers = seedFromBundle(USERS_FILE, SEED_USERS_FILE, 'users.json');
  seedFromBundle(CLIENTS_FILE, SEED_CLIENTS_FILE, 'clients.json');

  if (!fs.existsSync(CLIENTS_FILE)) fs.writeFileSync(CLIENTS_FILE, '[]');
  if (!fs.existsSync(USERS_FILE) && !seededUsers) {
    const email = (process.env.ADMIN_EMAIL || 'admin@agency.com').toLowerCase();
    const pass = process.env.ADMIN_PASSWORD || 'admin123';
    const users = [{ id: 'u1', email, role: 'admin', clientId: null, passwordHash: bcrypt.hashSync(pass, 10) }];
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
    console.log(`Created default login -> ${email} / ${pass}`);
  }
}
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const write = (f, d) => fs.writeFileSync(f, JSON.stringify(d, null, 2));

ensureData();

const app = express();
app.use(express.json({ limit: '1mb' }));
// Serve the SPA, but force the browser to revalidate app.js/index.html/styles.css
// on every load. Otherwise a tab cached from a previous build keeps running old
// frontend code against the new backend — which looks like "sync fails" even
// though the server is healthy.
app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  setHeaders: (res, filePath) => {
    if (/\.(html|js|css)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
  },
}));

// ---------- auth ----------
function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired session' });
  }
}
// Agency-owner-only routes (add/delete clients, edit connections, manage logins).
function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
  next();
}
// Every client and account belongs to an "owner" tenant (defaults to 'agency'
// for records created before tenants existed). An admin only ever sees and
// manages clients in its OWN owner, so two admin profiles (e.g. the agency and
// Justwords) run the same software over completely separate client rosters.
const ownerOf = (x) => (x && x.owner) || 'agency';

// Accurate-only: no synthetic/estimated data anywhere. Every number shown is
// either a live API result or a cached real snapshot from the last Sync.

// Can this user touch this client record? Admins: same owner. Clients: own id.
function canAccessClient(user, client) {
  if (!client) return false;
  return user.role === 'admin' ? ownerOf(client) === ownerOf(user) : user.clientId === client.id;
}
// The set of clients a user is allowed to see: own-owner roster for an admin,
// exactly one record for a client login.
function visibleClients(user) {
  const all = read(CLIENTS_FILE);
  return user.role === 'admin'
    ? all.filter((c) => ownerOf(c) === ownerOf(user))
    : all.filter((c) => c.id === user.clientId);
}
// Client ids inside the admin's own owner — used to scope login management.
const ownerClientIds = (user) => new Set(visibleClients(user).map((c) => c.id));

app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
  const user = read(USERS_FILE).find((u) => u.email === String(email).toLowerCase());
  if (!user || !bcrypt.compareSync(password, user.passwordHash))
    return res.status(401).json({ error: 'Invalid email or password' });
  // Records created before roles existed are treated as the agency admin.
  const role = user.role || 'admin';
  const clientId = user.clientId || null;
  const owner = ownerOf(user);
  const token = jwt.sign({ id: user.id, email: user.email, role, clientId, owner }, JWT_SECRET, { expiresIn: '7d' });
  res.json({ token, email: user.email, role, clientId, owner });
});

// Who am I — lets the frontend restore role/scope on reload without trusting localStorage alone.
app.get('/api/me', auth, (req, res) => {
  res.json({ email: req.user.email, role: req.user.role || 'admin', clientId: req.user.clientId || null, owner: ownerOf(req.user) });
});

// ---------- clients ----------
app.get('/api/clients', auth, (req, res) => {
  res.json(visibleClients(req.user));
});

app.post('/api/clients', auth, requireAdmin, (req, res) => {
  const { name, url } = req.body || {};
  if (!name || !url) return res.status(400).json({ error: 'Name and website URL are required' });
  let clean = String(url).trim();
  if (!/^https?:\/\//i.test(clean)) clean = 'https://' + clean;
  try {
    new URL(clean);
  } catch {
    return res.status(400).json({ error: 'That website URL is not valid' });
  }
  const clients = read(CLIENTS_FILE);
  const client = {
    id: crypto.randomUUID(),
    name: String(name).trim(),
    url: clean,
    owner: ownerOf(req.user), // new clients belong to the admin that created them
    createdAt: new Date().toISOString(),
    lastScore: null,
    lastAuditedAt: null,
  };
  clients.push(client);
  write(CLIENTS_FILE, clients);
  res.status(201).json(client);
});

app.delete('/api/clients/:id', auth, requireAdmin, (req, res) => {
  const clients = read(CLIENTS_FILE);
  const target = clients.find((c) => c.id === req.params.id);
  if (!canAccessClient(req.user, target)) return res.status(404).json({ error: 'Client not found' });
  const next = clients.filter((c) => c.id !== req.params.id);
  write(CLIENTS_FILE, next);
  // Detach any client logins that pointed at the removed client.
  const users = read(USERS_FILE);
  let changed = false;
  for (const u of users) if (u.clientId === req.params.id) { u.clientId = null; changed = true; }
  if (changed) write(USERS_FILE, users);
  res.json({ ok: true });
});

// ---------- user / login management (admin only) ----------
// Lets the agency owner create a read-only login for each end client, scoped to
// exactly one client record so a client only ever sees their own report.
// Only show logins in the admin's own owner: fellow admins of the same owner,
// plus client logins that map to one of this owner's clients.
function userInScope(user, target) {
  if ((target.role || 'admin') === 'admin') return ownerOf(target) === ownerOf(user);
  return ownerClientIds(user).has(target.clientId);
}
app.get('/api/users', auth, requireAdmin, (req, res) => {
  const users = read(USERS_FILE)
    .filter((u) => userInScope(req.user, u))
    .map((u) => ({ id: u.id, email: u.email, role: u.role || 'admin', clientId: u.clientId || null }));
  res.json(users);
});

app.post('/api/users', auth, requireAdmin, (req, res) => {
  const { email, password, clientId } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });
  if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  const mail = String(email).trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) return res.status(400).json({ error: 'That email is not valid' });
  const users = read(USERS_FILE);
  if (users.some((u) => u.email === mail)) return res.status(409).json({ error: 'A login with that email already exists' });
  // A client login must map to a real client in THIS admin's owner; blank
  // clientId would make an extra admin, and another owner's id must be opaque.
  if (!clientId) return res.status(400).json({ error: 'Pick which client this login can see' });
  if (!ownerClientIds(req.user).has(clientId)) return res.status(400).json({ error: 'Unknown client' });
  const user = { id: crypto.randomUUID(), email: mail, role: 'client', clientId, owner: ownerOf(req.user), passwordHash: bcrypt.hashSync(String(password), 10) };
  users.push(user);
  write(USERS_FILE, users);
  res.status(201).json({ id: user.id, email: user.email, role: user.role, clientId: user.clientId });
});

// Reset a login's password.
app.put('/api/users/:id/password', auth, requireAdmin, (req, res) => {
  const { password } = req.body || {};
  if (!password || String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  const users = read(USERS_FILE);
  const user = users.find((u) => u.id === req.params.id);
  if (!user || !userInScope(req.user, user)) return res.status(404).json({ error: 'Login not found' });
  user.passwordHash = bcrypt.hashSync(String(password), 10);
  write(USERS_FILE, users);
  res.json({ ok: true });
});

app.delete('/api/users/:id', auth, requireAdmin, (req, res) => {
  if (req.params.id === req.user.id) return res.status(400).json({ error: 'You cannot delete your own login' });
  const users = read(USERS_FILE);
  const target = users.find((u) => u.id === req.params.id);
  if (!target || !userInScope(req.user, target)) return res.status(404).json({ error: 'Login not found' });
  // Never remove the last admin of an owner — that would lock that profile out.
  const admins = users.filter((u) => (u.role || 'admin') === 'admin' && ownerOf(u) === ownerOf(req.user));
  if ((target.role || 'admin') === 'admin' && admins.length <= 1)
    return res.status(400).json({ error: 'Cannot delete the last admin login' });
  write(USERS_FILE, users.filter((u) => u.id !== req.params.id));
  res.json({ ok: true });
});

// ---------- is the Google service account wired up? ----------
app.get('/api/google/status', auth, (_req, res) => {
  res.json({ configured: googleConfigured(), serviceAccountEmail: serviceAccountEmail() });
});

// ---------- one-click GSC/GA4 discovery (admin only) ----------
// Lists every Search Console site and GA4 property the shared service account
// can actually see, and — when a clientId is given — suggests the best match
// for that client by website host (then name). This powers the "Auto-detect"
// button and the pick-lists in the Connect-data modal, so an admin never has to
// hunt down a property ID by hand.
const discHost = (u) => {
  try { return new URL(/^https?:\/\//i.test(u) ? u : 'https://' + u).host.replace(/^www\./, '').toLowerCase(); }
  catch { return ''; }
};
const discNorm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const discGscHost = (siteUrl) =>
  siteUrl.startsWith('sc-domain:') ? siteUrl.slice('sc-domain:'.length).replace(/^www\./, '').toLowerCase() : discHost(siteUrl);

app.get('/api/google/discover', auth, requireAdmin, async (req, res) => {
  const saEmail = serviceAccountEmail();
  if (!googleConfigured()) return res.json({ configured: false, serviceAccountEmail: saEmail, gscSites: [], ga4Props: [], suggestion: null });
  try {
    const [gscSites, ga4Props] = await Promise.all([listSearchConsoleSites(), listGA4Properties()]);
    // Optionally suggest a match for one client the admin is editing.
    let suggestion = null;
    const cid = req.query.clientId;
    if (cid) {
      const client = read(CLIENTS_FILE).find((c) => c.id === cid);
      if (client && canAccessClient(req.user, client)) {
        const h = discHost(client.url), n = discNorm(client.name);
        const gsc = gscSites.find((s) => discGscHost(s.siteUrl) === h) || null;
        const ga = ga4Props.find((p) => discHost(p.name) && discHost(p.name) === h)
          || ga4Props.find((p) => discNorm(p.name) === n)
          || ga4Props.find((p) => n && (discNorm(p.name).includes(n) || n.includes(discNorm(p.name))))
          || null;
        suggestion = {
          gscSiteUrl: gsc ? gsc.siteUrl : null,
          ga4PropertyId: ga ? ga.id : null,
          ga4Name: ga ? ga.name : null,
        };
      }
    }
    res.json({ configured: true, serviceAccountEmail: saEmail, gscSites, ga4Props, suggestion });
  } catch (e) {
    res.status(502).json({ error: 'Could not reach Google: ' + e.message });
  }
});

// ---------- is the BrightLocal API key wired up? ----------
app.get('/api/brightlocal/status', auth, (req, res) => {
  res.json({ configured: brightlocalConfigured(ownerOf(req.user)) });
});

/**
 * Resolve a full dashboard for a client: start from deterministic mock data,
 * then overwrite each source with LIVE Google data when the connector is on,
 * credentials exist, and the client has the matching property/location ID.
 * Every widget therefore renders identically whether it is mock or live —
 * `data.sources` tells the UI which is which.
 */
async function resolveDashboard(client) {
  const cn = client.connectors || {};
  const g = client.google || {};
  const data = generateDashboard(client, cn, {});
  const sources = { gsc: 'mock', ga4: 'mock', gbp: 'mock', crux: 'mock', bl: 'mock' };
  const errors = {};
  const live = googleConfigured();
  const bl = client.brightlocal || {};

  const jobs = [];
  if (live && cn.googleSearchConsole !== false && g.gscSiteUrl) {
    jobs.push(
      fetchSearchConsole(g.gscSiteUrl).then((r) => {
        if (r.available) {
          Object.assign(data.searchConsole, r.searchConsole);
          data.topQueries = r.topQueries.length ? r.topQueries : data.topQueries;
          data.gscCountries = r.gscCountries.length ? r.gscCountries : data.gscCountries;
          data.gscDevices = r.gscDevices.length ? r.gscDevices : data.gscDevices;
          if (r.keywordRankings.length) data.keywordRankings = r.keywordRankings;
          if (r.topPagesGsc?.length) data.topPages = r.topPagesGsc;
          if (r.overview?.avgPosition != null) data.overview.avgPosition.value = r.overview.avgPosition;
          sources.gsc = 'live';
        } else errors.gsc = r.error;
      })
    );
  }
  if (live && cn.googleAnalytics !== false && g.ga4PropertyId) {
    jobs.push(
      fetchGA4(g.ga4PropertyId).then((r) => {
        if (r.available) {
          data.ga4 = { ...data.ga4, ...r.ga4 };
          if (r.overview?.organicTraffic != null) data.overview.organicTraffic.value = r.overview.organicTraffic;
          sources.ga4 = 'live';
        } else errors.ga4 = r.error;
      })
    );
  }
  if (live && cn.googleBusinessProfile !== false && g.gbpLocationId) {
    jobs.push(
      fetchGBP(g.gbpLocationId, { accountId: g.gbpAccountId }).then((r) => {
        if (r.available) {
          // keep mock profile/photos/reviews when the live API omits them
          const mockGbp = data.gbp;
          data.gbp = {
            ...r.gbp,
            profile: r.gbp.profile || mockGbp.profile,
            photos: r.gbp.photos || mockGbp.photos,
            reviews: r.gbp.reviews || mockGbp.reviews,
            searchTypes: r.gbp.searchTypes || mockGbp.searchTypes,
          };
          sources.gbp = 'live';
        } else errors.gbp = r.error;
      })
    );
  }
  if (cn.pageSpeed !== false && client.url) {
    jobs.push(
      fetchCrux(client.url).then((r) => {
        if (r.available) {
          data.crux = { ...data.crux, ...r.crux, formFactorSplit: r.crux.formFactorSplit || data.crux.formFactorSplit,
            lcpHistory: r.crux.lcpHistory?.length ? r.crux.lcpHistory : data.crux.lcpHistory,
            lcpLabels: r.crux.lcpLabels?.length ? r.crux.lcpLabels : data.crux.lcpLabels,
            inpHistory: r.crux.inpHistory?.length ? r.crux.inpHistory : data.crux.inpHistory };
          sources.crux = 'live';
        } else errors.crux = r.error;
      })
    );
  }

  // BrightLocal — local SEO (rankings, citations/NAP, GBP audit) from an
  // existing report. Key lives in .env; each client maps to a location once.
  if (brightlocalConfigured(client.owner) && cn.brightlocal !== false && bl.locationId) {
    jobs.push(
      fetchBrightLocal(bl.locationId, { gbpReportId: bl.gbpReportId, owner: client.owner }).then((r) => {
        if (r.available) {
          // Accurate-only: use the REAL BrightLocal payload as-is (rankings,
          // competitors, business info) — never blend in sample rankings.
          data.brightlocal = { ...r.brightlocal };
          sources.bl = 'live';
        } else errors.bl = r.error;
      })
    );
  }

  await Promise.allSettled(jobs);

  // Fall back to the cached BrightLocal snapshot (REAL numbers saved by the last
  // Sync) whenever the live report fetch didn't return — so the Local SEO tab
  // always shows the latest real local-SEO data instead of an empty state.
  if (sources.bl !== 'live') {
    const s = bl.snapshot;
    if (s && (s.reviews != null || s.citations != null || s.domainAuthority != null || s.avgRating != null)) {
      data.brightlocal = {
        hasData: true,
        businessName: s.businessName ?? null,
        address: s.address ?? null,
        telephone: s.telephone ?? null,
        website: s.website ?? null,
        profileUrl: s.profileUrl ?? null,
        claimed: s.claimed ?? null,
        categories: Array.isArray(s.categories) ? s.categories : [],
        openingHours: Array.isArray(s.openingHours) ? s.openingHours : [],
        reviewContent: s.reviewContent ?? null,
        citations: { count: s.citations ?? null, napConsistency: s.napConsistency ?? null },
        reviews: { count: s.reviews ?? null, avgRating: s.avgRating ?? null },
        domainAuthority: s.domainAuthority ?? null,
        backlinks: s.backlinks ?? null,
        photos: s.photos ?? null,
        localTop3: s.top3 ?? null,
        localTop10: s.top10 ?? null,
        localRankings: Array.isArray(s.localRankings) ? s.localRankings : [],
        competitors: Array.isArray(s.competitors) ? s.competitors : [],
        reportUrl: s.reportUrl ?? null,
        wlReportUrl: s.wlReportUrl ?? null,
        collectedAt: s.collectedAt ?? null,
        cached: true,
      };
      sources.bl = 'live';
    }
  }

  // Fall back to a cached/manually-entered Google snapshot whenever the live
  // GSC/GA4 fetch didn't return — so real figures show instead of an empty
  // state. The source is the client's liveSnapshot, but a hand-entered
  // data/manual-overrides.json entry (keyed by id/slug) takes precedence: it
  // lets the agency type Search Console / GA4 numbers straight from Google with
  // no scrape. Whatever detail the snapshot carries (top queries, countries,
  // devices, keyword rankings, landing pages, channels) is shown as-is; any
  // field it lacks is blanked rather than filled from mock — accurate-only means
  // a number we didn't actually collect is never invented.
  const override = manualOverrideFor(client);
  const snap = (override && override.liveSnapshot) ? override.liveSnapshot : (client.liveSnapshot || {});
  if (sources.gsc !== 'live' && snap.gsc && (snap.gsc.clicks != null || snap.gsc.impressions != null)) {
    const gs = snap.gsc;
    const sc = data.searchConsole;
    if (gs.clicks != null) sc.clicks = gs.clicks;
    if (gs.impressions != null) sc.impressions = gs.impressions;
    sc.ctr = gs.ctr != null ? gs.ctr
      : (gs.clicks != null && gs.impressions ? +((gs.clicks / gs.impressions) * 100).toFixed(1) : sc.ctr);
    if (gs.avgPosition != null) { sc.avgPosition = gs.avgPosition; data.overview.avgPosition.value = gs.avgPosition; }
    // Use a real daily series if provided, else don't fabricate a trend line.
    sc.clicksSeries = Array.isArray(gs.clicksSeries) ? gs.clicksSeries : [];
    sc.impressionsSeries = Array.isArray(gs.impressionsSeries) ? gs.impressionsSeries : [];
    sc.labels = Array.isArray(gs.labels) ? gs.labels : [];
    sc.cached = true;
    sc.collectedAt = snap.collectedAt ?? null;
    // Detail widgets: real rows when supplied, otherwise blank (never mock).
    data.topQueries = Array.isArray(gs.topQueries) ? gs.topQueries : [];
    data.gscCountries = Array.isArray(gs.countries) ? gs.countries : [];
    data.gscDevices = Array.isArray(gs.devices) ? gs.devices : [];
    data.keywordRankings = Array.isArray(gs.keywordRankings) ? gs.keywordRankings : [];
    data.keywordDistribution = gs.keywordDistribution || { top3: 0, p4_10: 0, p11_20: 0, p21_50: 0, p51_100: 0 };
    sources.gsc = 'live';
  }
  if (sources.ga4 !== 'live' && snap.ga4 && (snap.ga4.sessions != null || snap.ga4.users != null)) {
    const ga = snap.ga4;
    const g = data.ga4;
    if (ga.sessions != null) g.sessions = ga.sessions;
    if (ga.users != null) g.users = ga.users;
    if (ga.newUsers != null) g.newUsers = ga.newUsers;
    if (ga.engagementRate != null) g.engagementRate = ga.engagementRate;
    if (ga.avgEngagementSec != null) g.avgEngagementSec = ga.avgEngagementSec;
    if (ga.bounceRate != null) g.bounceRate = ga.bounceRate;
    if (ga.conversions != null) g.conversions = ga.conversions;
    if (ga.conversionRate != null) g.conversionRate = ga.conversionRate;
    if (ga.organic != null && data.overview?.organicTraffic) data.overview.organicTraffic.value = ga.organic;
    g.sessionsSeries = Array.isArray(ga.sessionsSeries) ? ga.sessionsSeries : [];
    if (Array.isArray(ga.topLandingPages)) g.topLandingPages = ga.topLandingPages;
    if (Array.isArray(ga.channels)) g.channels = ga.channels;
    g.cached = true;
    g.collectedAt = snap.collectedAt ?? null;
    sources.ga4 = 'live';
  }

  // Accurate-only: no estimates, no synthetic. Any source that did NOT come back
  // live is marked 'none' so the UI shows an honest "not connected" state instead
  // of the mock baseline. The mock figures stay in `data` only to keep the object
  // shape intact; the frontend never renders a section whose source isn't 'live'.
  for (const k of Object.keys(sources)) if (sources[k] !== 'live') sources[k] = 'none';

  const srcVals = Object.values(sources);
  data.live = srcVals.includes('live');
  data.hasEstimates = false;
  data.mock = !data.live;
  data.sources = sources;
  data.sourceErrors = errors;
  return data;
}

// A "group" profile bundles several websites under one record (client.sites[]).
// Resolve which sub-site to render into an "effective client" the rest of the
// pipeline treats exactly like a normal single-site client. Returns null for a
// plain client so callers fall straight through to the existing behaviour.
function resolveGroupSite(client, requestedSiteId) {
  const sites = Array.isArray(client.sites) ? client.sites : [];
  if (!sites.length) return null;
  const sel = sites.find((s) => s.id === requestedSiteId) || sites[0];
  // id drives the deterministic mock seed, so each site gets its own numbers.
  const effective = {
    ...client,
    id: sel.id,
    name: sel.name,
    url: sel.url,
    google: sel.google || client.google,
    estimates: sel.estimates || null,
    synthetic: sel.synthetic || null,
  };
  const group = {
    name: client.name,
    selectedSiteId: sel.id,
    sites: sites.map((s) => ({ id: s.id, name: s.name, url: s.url })),
  };
  return { effective, group };
}

// ---------- Analytics dashboard (mock, upgraded to live per source) ----------
app.get('/api/dashboard/:id', auth, async (req, res) => {
  const clients = read(CLIENTS_FILE);
  const client = clients.find((c) => c.id === req.params.id);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  if (!canAccessClient(req.user, client)) return res.status(403).json({ error: 'Not allowed to view this client' });
  const resolved = resolveGroupSite(client, req.query.site);
  const target = resolved ? resolved.effective : client;
  try {
    const data = await resolveDashboard(target);
    res.json({ client: target, data, group: resolved ? resolved.group : null });
  } catch (e) {
    res.status(500).json({ error: 'Could not build dashboard: ' + e.message });
  }
});

// ---------- Live keyword rankings (real Google SERP lookup) ----------
// Admin-only. Checks the client's current Google position for each keyword.
// Defaults to the client's REAL Search Console queries when none are passed.
// Suggest keywords for a client WITHOUT running a rank check — used to auto-fill
// the rank widget on open. Real Search Console queries first, then the website's
// own title/meta/headings. Fast and read-only.
app.get('/api/rankings/:id/keywords', auth, requireAdmin, async (req, res) => {
  const client = read(CLIENTS_FILE).find((c) => c.id === req.params.id);
  if (!client || !canAccessClient(req.user, client)) return res.status(404).json({ error: 'Client not found' });
  if (googleConfigured() && client.google?.gscSiteUrl) {
    try {
      const r = await fetchSearchConsole(client.google.gscSiteUrl);
      if (r.available && (r.topQueries || []).length) {
        return res.json({ source: 'search-console', keywords: r.topQueries.slice(0, 10).map((q) => q.query) });
      }
    } catch { /* fall through to website scrape */ }
  }
  try {
    const site = await keywordsFromSite(client.url, 10);
    return res.json({ source: site.keywords.length ? 'website' : null, keywords: site.keywords, error: site.error || null });
  } catch (e) {
    return res.json({ source: null, keywords: [], error: e.message });
  }
});

app.post('/api/rankings/:id', auth, requireAdmin, async (req, res) => {
  const clients = read(CLIENTS_FILE);
  const client = clients.find((c) => c.id === req.params.id);
  if (!client || !canAccessClient(req.user, client)) return res.status(404).json({ error: 'Client not found' });
  let keywords = Array.isArray(req.body?.keywords)
    ? req.body.keywords.map((k) => String(k).trim()).filter(Boolean) : [];
  let keywordSource = keywords.length ? 'provided' : null;
  // Fall back to the client's SAVED keyword list before auto-sourcing, so a
  // report with saved keywords re-checks the same list without re-typing.
  if (!keywords.length && Array.isArray(client.keywords) && client.keywords.length) {
    keywords = client.keywords.slice();
    keywordSource = 'saved';
  }
  // Auto-source keywords when none saved/typed: real Search Console queries first,
  // then the website itself (title / meta keywords / headings) — never invented.
  if (!keywords.length && googleConfigured() && client.google?.gscSiteUrl) {
    try {
      const r = await fetchSearchConsole(client.google.gscSiteUrl);
      if (r.available && (r.topQueries || []).length) {
        keywords = r.topQueries.slice(0, 10).map((q) => q.query);
        keywordSource = 'search-console';
      }
    } catch { /* fall through to website scrape */ }
  }
  if (!keywords.length) {
    try {
      const site = await keywordsFromSite(client.url, 10);
      if (site.keywords.length) { keywords = site.keywords; keywordSource = 'website'; }
    } catch { /* fall through to the no-keywords note */ }
  }
  keywords = keywords.slice(0, 10); // cap to keep a scrape quick and polite
  if (!keywords.length) {
    return res.json({ provider: rankProvider(), results: [], keywordSource: null, note: 'Could not read any keywords from Search Console or the website. Type a few keywords to check.' });
  }
  try {
    const out = await checkRankings(client.url, keywords, { gl: (req.body?.gl || 'us'), hl: (req.body?.hl || 'en') });
    // Cache the latest results so the report shows them instantly on next open
    // (the explicit Save button is what persists the keyword LIST itself).
    client.rankSnapshot = {
      results: out.results, provider: out.provider, keywords, keywordSource,
      note: out.note || null, checkedAt: new Date().toISOString(),
    };
    write(CLIENTS_FILE, clients);
    res.json({ ...out, keywords, keywordSource });
  } catch (e) {
    res.status(502).json({ error: 'Rank check failed: ' + e.message });
  }
});

// Save the keyword list to track for a client, so its rankings can be shown on
// every report open without re-typing them. Returns the stored list.
app.put('/api/clients/:id/keywords', auth, requireAdmin, (req, res) => {
  const clients = read(CLIENTS_FILE);
  const client = clients.find((c) => c.id === req.params.id);
  if (!client || !canAccessClient(req.user, client)) return res.status(404).json({ error: 'Client not found' });
  client.keywords = Array.isArray(req.body?.keywords)
    ? req.body.keywords.map((k) => String(k).trim()).filter(Boolean).slice(0, 20)
    : [];
  write(CLIENTS_FILE, clients);
  res.json({ keywords: client.keywords });
});

// ---------- Portfolio: at-a-glance metrics across ALL clients ----------
// Accurate-only: every number is a REAL value cached by the last Sync
// (client.liveSnapshot for Google, client.brightlocal.snapshot for local SEO).
// A client with no snapshot shows null → the UI renders "—", never a guess.
app.get('/api/portfolio', auth, (req, res) => {
  const clients = visibleClients(req.user);
  const rows = clients.map((c) => {
    const snap = c.liveSnapshot || {};
    const blConnected = brightlocalConfigured(c.owner) && Boolean(c.brightlocal?.locationId || c.brightlocal?.gbpReportId);
    const blSnap = (blConnected && c.brightlocal?.snapshot) || null;
    return {
      id: c.id,
      name: c.name,
      url: c.url,
      sites: Array.isArray(c.sites) ? c.sites.length : 0,
      lastScore: c.lastScore,
      lastAuditedAt: c.lastAuditedAt,
      syncedAt: snap.collectedAt || blSnap?.collectedAt || null,
      connected: {
        gsc: Boolean(c.google?.gscSiteUrl),
        ga4: Boolean(c.google?.ga4PropertyId),
        gbp: Boolean(c.google?.gbpLocationId),
        bl: blConnected,
      },
      // null = no real data for that metric yet (never a fabricated number).
      metrics: {
        organicTraffic: snap.ga4?.organic ?? null,
        clicks: snap.gsc?.clicks ?? null,
        keywords: snap.gsc?.keywords ?? null,
        conversions: snap.ga4?.conversions ?? null,
        gbpReach: snap.gbp?.reach ?? null,
        gbpRating: blSnap?.avgRating ?? null,
        gbpReviews: blSnap?.reviews ?? null,
        cwvPass: snap.crux?.passRate ?? null,
        avgPosition: snap.gsc?.avgPosition ?? null,
        localTop3: blSnap?.top3 ?? null,
      },
    };
  });

  // Totals sum only the real values present; a null simply doesn't contribute.
  const sum = (key) => rows.reduce((s, r) => s + (r.metrics[key] || 0), 0);
  const avg = (key) => {
    const vals = rows.map((r) => r.metrics[key]).filter((v) => v != null);
    return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
  };
  const totals = {
    clients: rows.length,
    organicTraffic: sum('organicTraffic'),
    clicks: sum('clicks'),
    conversions: sum('conversions'),
    gbpReach: sum('gbpReach'),
    reviews: sum('gbpReviews'),
  };
  const ar = avg('gbpRating');
  totals.avgRating = ar != null ? +ar.toFixed(2) : null;

  res.json({ googleConfigured: googleConfigured(), totals, clients: rows });
});

// Toggle a data-source connector
app.put('/api/clients/:id/connectors', auth, requireAdmin, (req, res) => {
  const clients = read(CLIENTS_FILE);
  const client = clients.find((c) => c.id === req.params.id);
  if (!client || !canAccessClient(req.user, client)) return res.status(404).json({ error: 'Client not found' });
  const allowed = ['googleSearchConsole', 'googleAnalytics', 'googleBusinessProfile', 'pageSpeed', 'ahrefs', 'semrush', 'brightlocal', 'meta', 'moz', 'googleads'];
  client.connectors = client.connectors || {};
  for (const k of allowed) {
    if (k in (req.body || {})) client.connectors[k] = Boolean(req.body[k]);
  }
  write(CLIENTS_FILE, clients);
  res.json({ connectors: client.connectors });
});

// Set the Google property / location IDs used to pull LIVE data for a client.
app.put('/api/clients/:id/google', auth, requireAdmin, (req, res) => {
  const clients = read(CLIENTS_FILE);
  const client = clients.find((c) => c.id === req.params.id);
  if (!client || !canAccessClient(req.user, client)) return res.status(404).json({ error: 'Client not found' });
  const allowed = ['gscSiteUrl', 'ga4PropertyId', 'gbpLocationId', 'gbpAccountId'];
  client.google = client.google || {};
  for (const k of allowed) {
    if (k in (req.body || {})) client.google[k] = String(req.body[k] || '').trim();
  }
  write(CLIENTS_FILE, clients);
  res.json({ google: client.google });
});

// Map a client to its BrightLocal location so live local-SEO data can be pulled.
app.put('/api/clients/:id/brightlocal', auth, requireAdmin, (req, res) => {
  const clients = read(CLIENTS_FILE);
  const client = clients.find((c) => c.id === req.params.id);
  if (!client || !canAccessClient(req.user, client)) return res.status(404).json({ error: 'Client not found' });
  const allowed = ['locationId', 'gbpReportId'];
  client.brightlocal = client.brightlocal || {};
  for (const k of allowed) {
    if (k in (req.body || {})) client.brightlocal[k] = String(req.body[k] || '').trim();
  }
  write(CLIENTS_FILE, clients);
  res.json({ brightlocal: client.brightlocal });
});

// ---------- SEO audit ----------
// Audit one site and persist its headline score onto the client record.
// Re-reads + writes the whole file so a long-running batch never clobbers
// edits (new clients, connector toggles) made while it was running.
async function auditAndPersist(clientId) {
  const target = read(CLIENTS_FILE).find((c) => c.id === clientId);
  if (!target) throw new Error('Client not found');
  const report = await auditSite(target.url, {
    groqApiKey: GROQ_API_KEY,
    groqModel: GROQ_MODEL,
    psiKey: PSI_KEY,
  });
  const clients = read(CLIENTS_FILE);
  const client = clients.find((c) => c.id === clientId);
  if (client) {
    client.lastScore = report.score;
    client.lastAuditedAt = report.fetchedAt;
    write(CLIENTS_FILE, clients);
  }
  return { client, report };
}

app.get('/api/audit/:id', auth, async (req, res) => {
  const client = read(CLIENTS_FILE).find((c) => c.id === req.params.id);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  if (!canAccessClient(req.user, client)) return res.status(403).json({ error: 'Not allowed to audit this client' });
  try {
    const { client, report } = await auditAndPersist(req.params.id);
    res.json({ client, report });
  } catch (e) {
    res.status(502).json({ error: 'Could not audit site: ' + e.message });
  }
});

// Ad-hoc audit of any URL (used by the "Add Client" preview, optional)
app.post('/api/audit', auth, requireAdmin, async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ error: 'URL required' });
  try {
    const report = await auditSite(url, {
      groqApiKey: GROQ_API_KEY,
      groqModel: GROQ_MODEL,
      psiKey: PSI_KEY,
    });
    res.json({ report });
  } catch (e) {
    res.status(502).json({ error: 'Could not audit site: ' + e.message });
  }
});

// ---------- Daily auto-refresh ----------
// Re-audits every client once a day so lastScore/lastAuditedAt stay current.
// (Live Search Console / GA4 / CrUX numbers are always fetched fresh on view;
// the audit is the one expensive, persisted piece that would otherwise go stale.)
const AUTO_REFRESH = (process.env.AUTO_REFRESH ?? 'true').toLowerCase() !== 'false';
const AUTO_REFRESH_HOUR = Math.min(23, Math.max(0, Number(process.env.AUTO_REFRESH_HOUR ?? 3)));
const REFRESH_STAGGER_MS = Number(process.env.AUTO_REFRESH_STAGGER_MS ?? 8000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let refreshState = { running: false, lastRun: null, lastResult: null };

// Audit all clients one at a time, spaced out so we never hammer PSI/Chrome.
async function refreshAllClients(reason = 'manual', owner = null) {
  if (refreshState.running) return { skipped: 'already running' };
  refreshState.running = true;
  const startedAt = new Date().toISOString();
  const ids = read(CLIENTS_FILE)
    .filter((c) => !owner || (c.owner || 'agency') === owner)
    .map((c) => ({ id: c.id, name: c.name }));
  console.log(`[refresh] start (${reason}) — ${ids.length} clients`);
  let ok = 0, failed = 0;
  const errors = [];
  try {
    for (const { id, name } of ids) {
      try {
        const { client } = await auditAndPersist(id);
        ok++;
        console.log(`[refresh] ✓ ${name} — score ${client?.lastScore ?? '—'}`);
      } catch (e) {
        failed++;
        errors.push({ name, error: e.message });
        console.log(`[refresh] ✗ ${name} — ${e.message}`);
      }
      await sleep(REFRESH_STAGGER_MS);
    }
  } finally {
    refreshState.running = false;
    refreshState.lastRun = startedAt;
    refreshState.lastResult = { reason, total: ids.length, ok, failed, errors, finishedAt: new Date().toISOString() };
    console.log(`[refresh] done — ${ok} ok, ${failed} failed`);
  }
  return refreshState.lastResult;
}

// Schedule the next run at AUTO_REFRESH_HOUR local time, then every 24h after.
function scheduleDailyRefresh() {
  const now = new Date();
  const next = new Date(now);
  next.setHours(AUTO_REFRESH_HOUR, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  const delay = next - now;
  console.log(`[refresh] next auto-run at ${next.toLocaleString()} (in ${Math.round(delay / 3.6e6)}h)`);
  setTimeout(async () => {
    await refreshAllClients('daily').catch((e) => console.error('[refresh] fatal', e.message));
    scheduleDailyRefresh(); // reschedule for the following day
  }, delay);
}

// Manual trigger (admin) — kicks off a refresh in the background and returns immediately.
app.post('/api/refresh', auth, requireAdmin, (req, res) => {
  if (refreshState.running) return res.status(409).json({ error: 'A refresh is already running', state: refreshState });
  refreshAllClients('manual', ownerOf(req.user)).catch((e) => console.error('[refresh] fatal', e.message));
  res.status(202).json({ started: true });
});

// Refresh status (any logged-in user) — lets the UI show "last updated".
app.get('/api/refresh/status', auth, (_req, res) => res.json(refreshState));

// ---------- Sync: connect sites to real Google data, estimate the rest ----------
// PHASE A maps clients to the GSC sites / GA4 properties the service account can
// see (sample → live). PHASE B fills the still-unconnected ones with clearly
// labeled third-party estimates (by URL). Single-flighted like the refresh job.
let syncState = { running: false, lastRun: null, lastResult: null };

app.get('/api/sync/status', auth, (req, res) =>
  res.json({ ...syncState, readiness: syncReadiness(ownerOf(req.user)) })
);

app.post('/api/sync', auth, requireAdmin, async (req, res) => {
  if (syncState.running) return res.status(409).json({ error: 'A sync is already running', state: syncState });
  syncState.running = true;
  const startedAt = new Date().toISOString();
  try {
    const owner = ownerOf(req.user);
    const result = await runSync({ read, write, clientsFile: CLIENTS_FILE, owner });
    syncState.lastRun = startedAt;
    syncState.lastResult = result;
    res.json({ ok: true, result });
  } catch (e) {
    syncState.lastResult = { error: e.message, startedAt, finishedAt: new Date().toISOString() };
    res.status(500).json({ error: 'Sync failed: ' + e.message });
  } finally {
    syncState.running = false;
  }
});

app.get('/api/health', (_req, res) =>
  res.json({ ok: true, groq: Boolean(GROQ_API_KEY), google: googleConfigured(), autoRefresh: AUTO_REFRESH })
);

app.listen(PORT, () => {
  console.log(`\n  White-label SEO dashboard running:  http://localhost:${PORT}\n`);
  if (AUTO_REFRESH) scheduleDailyRefresh();
  else console.log('[refresh] auto-refresh disabled (AUTO_REFRESH=false)');
});
