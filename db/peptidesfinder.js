// PeptidesFinder referrals panel (2026-12-28).
//
// Owner-only dashboard panel showing, per site, the visitors Google
// Analytics attributes to PeptidesFinder (peptidesfinder.is) and what
// they did: landing pages, checkout starts, purchases, tickets/contact,
// outbound clicks and on-site searches.
//
// How it reads GA4: the GA4 Data API (v1beta runReport) with a Google
// service-account key, signed as a JWT with node crypto — no new
// dependencies. Two keys, because access is granted per GA4 property:
//   GA_SA_JSON      apex service account — reader for GLP + QWB once
//                   Viewer access is granted on those properties
//   GA_SA_JSON_HKL  HKL service account — reads the HKL property today
// A site whose key has no Viewer access yet reports status "no_access"
// with a plain-words message (never invented numbers) and lights up on
// its own once the grant is made. Keys/tokens never reach the browser
// or the logs.
//
// Outbound links from PeptidesFinder carry no UTM tags (checked
// 2026-12-28), so referrals are matched on sessionSource containing
// "peptidesfinder" (case-insensitive). Counts therefore only include
// visitors who accept cookies on the destination site.

const crypto = require('crypto');

const SITES = [
  { key: 'hkl', name: 'Helix King Labs', domain: 'helixkinglabs.com', propertyId: '556856239', envVar: 'GA_SA_JSON_HKL', fallbackEnvVar: 'GA_SA_JSON' },
  { key: 'glp', name: 'GLP', domain: 'glplab.net', propertyId: '566025477', envVar: 'GA_SA_JSON' },
  { key: 'qwb', name: 'QWB', domain: 'qwbiotech.com', propertyId: '564539695', envVar: 'GA_SA_JSON' },
];

const EVENT_NAMES = [
  'begin_checkout', 'purchase', 'ticket_created', 'outbound_click',
  'search', 'add_to_cart', 'view_item',
];

const VALID_DAYS = [7, 28, 90];
const CACHE_MS = 15 * 60 * 1000;
const GA_SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';

// ---------- pure helpers (unit-tested) ----------

function parseDays(raw) {
  const n = Number(raw);
  return VALID_DAYS.includes(n) ? n : 28;
}

function buildSourceFilter() {
  return {
    filter: {
      fieldName: 'sessionSource',
      stringFilter: { matchType: 'CONTAINS', value: 'peptidesfinder', caseSensitive: false },
    },
  };
}

function dateRange(days) {
  // Last N days including today, so a badge that went on today shows up.
  return [{ startDate: (days - 1) + 'daysAgo', endDate: 'today' }];
}

function buildReportBody(kind, days) {
  const base = { dateRanges: dateRange(days), dimensionFilter: buildSourceFilter() };
  if (kind === 'totals') {
    return Object.assign(base, {
      metrics: [
        { name: 'sessions' }, { name: 'totalUsers' },
        { name: 'engagedSessions' }, { name: 'screenPageViews' },
      ],
    });
  }
  if (kind === 'landing') {
    return Object.assign(base, {
      dimensions: [{ name: 'landingPagePlusQueryString' }],
      metrics: [{ name: 'sessions' }],
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
      limit: 10,
    });
  }
  if (kind === 'events') {
    return Object.assign(base, {
      dimensions: [{ name: 'eventName' }],
      metrics: [{ name: 'eventCount' }],
      dimensionFilter: {
        andGroup: {
          expressions: [
            buildSourceFilter(),
            { filter: { fieldName: 'eventName', inListFilter: { values: EVENT_NAMES.slice() } } },
          ],
        },
      },
    });
  }
  if (kind === 'searchTerms') {
    return Object.assign(base, {
      dimensions: [{ name: 'customEvent:search_term' }],
      metrics: [{ name: 'eventCount' }],
      dimensionFilter: {
        andGroup: {
          expressions: [
            buildSourceFilter(),
            { filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: 'search' } } },
          ],
        },
      },
      orderBys: [{ metric: { metricName: 'eventCount' }, desc: true }],
      limit: 10,
    });
  }
  throw new Error('unknown report kind: ' + kind);
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function parseTotals(report) {
  const row = report && report.rows && report.rows[0];
  const vals = row && row.metricValues ? row.metricValues.map((m) => num(m.value)) : [];
  return {
    sessions: vals[0] || 0,
    users: vals[1] || 0,
    engagedSessions: vals[2] || 0,
    pageViews: vals[3] || 0,
  };
}

function parseLanding(report) {
  const rows = (report && report.rows) || [];
  return rows.map((r) => ({
    page: (r.dimensionValues && r.dimensionValues[0] && r.dimensionValues[0].value) || '(not set)',
    sessions: num(r.metricValues && r.metricValues[0] && r.metricValues[0].value),
  }));
}

function parseEvents(report) {
  const out = {};
  EVENT_NAMES.forEach((e) => { out[e] = 0; });
  const rows = (report && report.rows) || [];
  rows.forEach((r) => {
    const name = r.dimensionValues && r.dimensionValues[0] && r.dimensionValues[0].value;
    if (name && Object.prototype.hasOwnProperty.call(out, name)) {
      out[name] = num(r.metricValues && r.metricValues[0] && r.metricValues[0].value);
    }
  });
  return out;
}

function parseSearchTerms(report) {
  const rows = (report && report.rows) || [];
  return rows
    .map((r) => ({
      term: (r.dimensionValues && r.dimensionValues[0] && r.dimensionValues[0].value) || '',
      count: num(r.metricValues && r.metricValues[0] && r.metricValues[0].value),
    }))
    .filter((t) => t.term && t.term !== '(not set)');
}

// Turn a GA API failure into a plain-words per-site state. A 403 /
// PERMISSION_DENIED means the service account simply has not been
// granted Viewer on that property yet — that is expected for GLP/QWB
// until Ryan grants it, so it gets its own honest message.
function classifyError(status, message) {
  const msg = String(message || '');
  if (status === 403 || /PERMISSION_DENIED|permission/i.test(msg)) {
    return {
      status: 'no_access',
      message: 'Not connected yet — needs Viewer access granted in Google Analytics for this site. Numbers will appear here automatically once that is done.',
    };
  }
  return {
    status: 'error',
    message: 'Could not load Google Analytics numbers for this site right now. Try Refresh in a few minutes.',
  };
}

// ---------- service-account auth + GA4 Data API ----------

const tokenCache = new Map(); // client_email -> { token, expiresAt }

function base64url(input) {
  return Buffer.from(input).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function parseServiceAccount(raw) {
  if (!raw) return null;
  try {
    const sa = JSON.parse(raw);
    if (sa && sa.client_email && sa.private_key) return sa;
  } catch (e) { /* fall through */ }
  return null;
}

async function getAccessToken(sa) {
  const cached = tokenCache.get(sa.client_email);
  if (cached && cached.expiresAt > Date.now() + 60000) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(JSON.stringify({
    iss: sa.client_email,
    scope: GA_SCOPE,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(header + '.' + claims);
  const signature = signer.sign(sa.private_key, 'base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const jwt = header + '.' + claims + '.' + signature;
  const resp = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }).toString(),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    const err = new Error('token request failed (' + resp.status + ')');
    err.status = resp.status;
    throw err;
  }
  tokenCache.set(sa.client_email, {
    token: data.access_token,
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
  });
  return data.access_token;
}

async function runReport(sa, propertyId, body) {
  const token = await getAccessToken(sa);
  const resp = await fetch(
    'https://analyticsdata.googleapis.com/v1beta/properties/' + propertyId + ':runReport',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(
      (data && data.error && (data.error.status || data.error.message)) || ('GA request failed (' + resp.status + ')')
    );
    err.status = resp.status;
    throw err;
  }
  return data;
}

async function siteStats(site, days) {
  const base = {
    key: site.key, name: site.name, domain: site.domain, propertyId: site.propertyId,
  };
  const raw = process.env[site.envVar] ||
    (site.fallbackEnvVar ? process.env[site.fallbackEnvVar] : '');
  const sa = parseServiceAccount(raw);
  if (!sa) {
    return Object.assign(base, {
      status: 'error',
      message: 'Not connected yet — the Google Analytics key for this site is not set on the dashboard.',
    });
  }
  let totals;
  try {
    totals = parseTotals(await runReport(sa, site.propertyId, buildReportBody('totals', days)));
  } catch (e) {
    return Object.assign(base, classifyError(e.status, e.message));
  }
  const out = Object.assign(base, {
    status: 'ok',
    message: null,
    totals,
    landingPages: [],
    events: parseEvents(null),
    searchTerms: null,
    searchTermsNote: null,
  });
  const [landing, events, terms] = await Promise.allSettled([
    runReport(sa, site.propertyId, buildReportBody('landing', days)),
    runReport(sa, site.propertyId, buildReportBody('events', days)),
    runReport(sa, site.propertyId, buildReportBody('searchTerms', days)),
  ]);
  if (landing.status === 'fulfilled') out.landingPages = parseLanding(landing.value);
  if (events.status === 'fulfilled') out.events = parseEvents(events.value);
  if (terms.status === 'fulfilled') {
    out.searchTerms = parseSearchTerms(terms.value);
  } else {
    // customEvent:search_term is not registered on every property —
    // drop it gracefully instead of failing the whole panel.
    out.searchTermsNote = 'Search terms not available for this site (Google Analytics has no search-term field set up there). Search counts above still work.';
  }
  return out;
}

// ---------- route ----------

const statsCache = new Map(); // days -> { at, data }

function mountPeptidesFinder(app, authRequired) {
  app.get('/api/peptidesfinder/stats', authRequired, async (req, res) => {
    const days = parseDays(req.query.days);
    const refresh = req.query.refresh === '1';
    if (!process.env.GA_SA_JSON && !process.env.GA_SA_JSON_HKL) {
      return res.json({ configured: false, days, sites: [] });
    }
    const hit = statsCache.get(days);
    if (!refresh && hit && Date.now() - hit.at < CACHE_MS) {
      return res.json(Object.assign({}, hit.data, { cached: true }));
    }
    try {
      const sites = await Promise.all(SITES.map((s) => siteStats(s, days)));
      const data = {
        configured: true,
        days,
        generatedAt: new Date().toISOString(),
        cached: false,
        sites,
      };
      statsCache.set(days, { at: Date.now(), data });
      res.json(data);
    } catch (e) {
      console.error('peptidesfinder stats', e.message);
      res.status(500).json({ error: 'Could not load PeptidesFinder referral numbers.' });
    }
  });
}

module.exports = {
  mountPeptidesFinder,
  // exported for tests
  SITES, EVENT_NAMES, VALID_DAYS,
  parseDays, buildSourceFilter, buildReportBody,
  parseTotals, parseLanding, parseEvents, parseSearchTerms,
  classifyError,
};
