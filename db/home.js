// Apex dashboard — Card home (2026-10-28, Ryan: "Let's build it").
//
// The landing view: 9 cards, title + status numbers only. Tap a card and
// that piece opens. Card set: Audits, Local SEO, Websites, Bots,
// Invoices, Email, Customers, Mock-ups, M.R. TV. Silverback Group footer.
//
// Rules this module lives by (Ryan's card-by-card review, Oct 28):
//  - AUDITS: no buy buttons in the backend (frontend only). Three queues
//    with REAL counts from live order/purchase data — never hardcoded.
//    The queue counts live ONLY inside the Audits detail, nowhere else.
//    Each queue splits by customer email, and every row shows the email +
//    the website URL + the matched Stripe reference. A purchase recorded
//    in the dashboard IS the invoice match (Ryan matches the Stripe
//    notification when he records it); an order with no purchase yet
//    shows "not matched yet" — never a faked reference.
//  - LOCAL SEO: to-do lane (front-end signups land here) -> tracking
//    lane (setup done, flags monitored).
//  - WEBSITES: existing sites; names are clickable links (frontend).
//  - BOTS: treated like websites — built, then added here; pending
//    while being built. No order form.
//  - INVOICES: left as-is (Ryan is coming back to it). The home endpoint
//    only READS invoice state for the card number.
//  - EMAIL: Resend stats via the /emails/metrics API when RESEND_API_KEY
//    is configured; honest "not connected" slots when it is not. HKL +
//    Apex share one Resend account, so the numbers are combined.
//  - CUSTOMERS: searchable list, add + pick product(s), Has /
//    Outstanding / Before per customer.
//  - MOCK-UPS: tracking list; click to reveal the full version.
//  - M.R. TV: coming-soon shape — start = invoice date, end = start +
//    1 year (yearly) / + 1 month (monthly), days left front and center.
//    NO credits, NO pause. Invoice route (TV provider vs Apex) is OPEN.
"use strict";
const https = require("https");
const { getPool, pgEnabled } = require("./pg");
const store = require("./store");
const { computeRows, loadApprovals, loadReminderState } = require("../upcoming");

const APEX_PRODUCTS = [
  "Small Business Website", "Church Website", "GBP Setup",
  "Annual Website Renewal", "Tracking Audit", "Fix Guide",
  "Audit + Guide Bundle", "Local SEO", "Telegram Bot", "Discord Bot",
  "M.R. TV",
];

function noPg(res) {
  res.status(503).json({ error: "unavailable (Postgres not configured)" });
  return true;
}
function cleanStr(s, n) { return String(s || "").trim().slice(0, n || 200); }
function isEmail(s) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || "")); }
// Renewal amount in integer cents. null/"" => null (no automated invoice).
// Returns false when the value is present but not a valid non-negative amount.
function parseRenewalAmount(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = Math.round(Number(v));
  if (!isFinite(n) || n < 0) return false;
  return n;
}
function fmtCents(c) { return "$" + (c / 100).toFixed(2).replace(/\.00$/, ""); }
function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
// Pay button (Ryan 2026-11-04 email-buttons rule: proper button + raw link
// below as fallback, never a bare long URL). Cash App URL is a constant.
// Cash App link for M.R. TV renewal / win-back emails. Module scope:
// payButtonHtml() (also module scope) builds the button, and the renewal
// handler inside mountHome uses the same link. (Was a const inside
// mountHome only — payButtonHtml() threw "MRTV_CASHAPP is not defined"
// the first time a renewal email was actually due, 2026-11-24.)
const MRTV_CASHAPP = "https://cash.app/$ApexKingDigital";
function cashAppUrl(amountCents) {
  const c = Number(amountCents) || 0;
  if (c <= 0) return MRTV_CASHAPP;
  return MRTV_CASHAPP + "/" + (c % 100 === 0 ? String(c / 100) : (c / 100).toFixed(2));
}
function payButtonHtml(amountCents) {
  const url = cashAppUrl(amountCents);
  return "<p><a href=\"" + url + "\" style=\"display:inline-block;background:#1a73e8;color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:6px;font-weight:bold;font-size:16px;\">Pay Bill</a></p>" +
    "<p style=\"font-size:12px;color:#666;\">Or copy this link:<br><a href=\"" + url + "\" style=\"color:#1a73e8;word-break:break-all;\">" + url + "</a></p>";
}

// Dates in Ryan's timezone (America/New_York) as YYYY-MM-DD.
function nyToday() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}
function nyMonthStart() {
  const t = nyToday();
  return t.slice(0, 8) + "01";
}
function addMonthsISO(iso, n) {
  const d = new Date(iso + "T12:00:00Z");
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + n;
  const day = d.getUTCDate();
  const nd = new Date(Date.UTC(y, m, 1));
  const last = new Date(Date.UTC(nd.getUTCFullYear(), nd.getUTCMonth() + 1, 0)).getUTCDate();
  nd.setUTCDate(Math.min(day, last));
  return nd.toISOString().slice(0, 10);
}
function addYearsISO(iso, n) {
  const d = new Date(iso + "T12:00:00Z");
  const nd = new Date(Date.UTC(d.getUTCFullYear() + n, d.getUTCMonth(), d.getUTCDate()));
  return nd.toISOString().slice(0, 10);
}
function daysBetween(a, b) {
  return Math.round((new Date(b + "T12:00:00Z") - new Date(a + "T12:00:00Z")) / 86400000);
}
function addDaysISO(iso, n) {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
// Days-left headline for an M.R. TV customer. Paid lines follow the plan
// end_date; a customer with ONLY demo lines follows the latest demo line's
// 24h expiry (demos are sub=99, ~1 day).
function mrtvDaysLeft(r, today) {
  const lines = Array.isArray(r.lines) ? r.lines : [];
  const demos = lines.filter((l) => l.demo);
  const live = lines.filter((l) => !l.demo);
  // Paid lines (or no lines yet): the plan end_date governs. Demo-only:
  // the latest demo line's 24h expiry governs.
  if (live.length || !demos.length)
    return r.end_date ? daysBetween(today, r.end_date.toISOString().slice(0, 10)) : null;
  let latest = null;
  for (const l of demos) {
    if (l.created_at) {
      const exp = addDaysISO(String(l.created_at).slice(0, 10), 1);
      if (!latest || exp > latest) latest = exp;
    }
  }
  return latest ? daysBetween(today, latest) : null;
}

// ---------- audit queues (real counts, live data only) ----------
// Pending = work Ryan still has to do:
//   audit queue:  orders (choice audit, status ordered) awaiting a
//                 payment match + audit creation, PLUS audits with a
//                 recorded $25 audit purchase whose report hasn't gone
//                 out yet.
//   bundle queue: orders (choice bundle, status ordered), PLUS audits
//                 with a recorded $40 bundle purchase where the report
//                 or the guide still hasn't gone out.
//   guide queue:  audits with a recorded $25 guide-only purchase whose
//                 guide hasn't been delivered yet. (Bundle audits live
//                 in the bundle queue, not here — no double-counting.)
// A test order / test purchase never counts (is_test / the inert
// test-apex-order row is status 'audited' anyway).
async function buildQueues(pool) {
  const { rows: orders } = await pool.query(
    `SELECT id, website, domain, store_type, choice, buyer_email, status, created_at
     FROM audit_orders WHERE status = 'ordered' ORDER BY created_at ASC`);
  const { rows: paid } = await pool.query(
    `SELECT a.id, a.domain, a.masked_domain, a.store_type, a.unlock_status, a.guide_status,
            (SELECT buyer_email FROM audit_purchases p WHERE p.audit_id = a.id AND p.is_test = FALSE AND p.kind = 'audit' ORDER BY p.created_at DESC LIMIT 1) AS audit_buyer,
            (SELECT stripe_ref FROM audit_purchases p WHERE p.audit_id = a.id AND p.is_test = FALSE AND p.kind = 'audit' ORDER BY p.created_at DESC LIMIT 1) AS audit_ref,
            (SELECT amount_cents FROM audit_purchases p WHERE p.audit_id = a.id AND p.is_test = FALSE AND p.kind = 'audit' ORDER BY p.created_at DESC LIMIT 1) AS audit_amount,
            (SELECT created_at FROM audit_purchases p WHERE p.audit_id = a.id AND p.is_test = FALSE AND p.kind = 'audit' ORDER BY p.created_at DESC LIMIT 1) AS audit_at,
            (SELECT buyer_email FROM audit_purchases p WHERE p.audit_id = a.id AND p.is_test = FALSE AND p.kind = 'bundle' ORDER BY p.created_at DESC LIMIT 1) AS bundle_buyer,
            (SELECT stripe_ref FROM audit_purchases p WHERE p.audit_id = a.id AND p.is_test = FALSE AND p.kind = 'bundle' ORDER BY p.created_at DESC LIMIT 1) AS bundle_ref,
            (SELECT amount_cents FROM audit_purchases p WHERE p.audit_id = a.id AND p.is_test = FALSE AND p.kind = 'bundle' ORDER BY p.created_at DESC LIMIT 1) AS bundle_amount,
            (SELECT created_at FROM audit_purchases p WHERE p.audit_id = a.id AND p.is_test = FALSE AND p.kind = 'bundle' ORDER BY p.created_at DESC LIMIT 1) AS bundle_at,
            (SELECT buyer_email FROM audit_purchases p WHERE p.audit_id = a.id AND p.is_test = FALSE AND p.kind = 'guide' ORDER BY p.created_at DESC LIMIT 1) AS guide_buyer,
            (SELECT stripe_ref FROM audit_purchases p WHERE p.audit_id = a.id AND p.is_test = FALSE AND p.kind = 'guide' ORDER BY p.created_at DESC LIMIT 1) AS guide_ref,
            (SELECT amount_cents FROM audit_purchases p WHERE p.audit_id = a.id AND p.is_test = FALSE AND p.kind = 'guide' ORDER BY p.created_at DESC LIMIT 1) AS guide_amount,
            (SELECT created_at FROM audit_purchases p WHERE p.audit_id = a.id AND p.is_test = FALSE AND p.kind = 'guide' ORDER BY p.created_at DESC LIMIT 1) AS guide_at,
            EXISTS (SELECT 1 FROM audit_deliveries d WHERE d.audit_id = a.id AND d.kind = 'report' AND d.is_test = FALSE) AS report_sent
     FROM audits a
     WHERE a.unlock_status IN ('audit_paid', 'guide_paid', 'bundle_paid')`);
  const queues = {
    audit: { label: "Website Tracking Audit", items: [] },
    guide: { label: "Tracking Fix Guide", items: [] },
    bundle: { label: "Audit + Guide Bundle", items: [] },
  };
  const byEmail = (items) => {
    const m = {};
    for (const it of items) {
      const k = it.buyerEmail || "(no email given)";
      m[k] = (m[k] || 0) + 1;
    }
    return Object.entries(m).map(([email, count]) => ({ email, count }))
      .sort((a, b) => b.count - a.count || a.email.localeCompare(b.email));
  };
  for (const o of orders) {
    const item = {
      source: "order", orderId: o.id, auditId: o.audit_id || null,
      domain: o.domain, website: o.website, storeType: o.store_type,
      buyerEmail: o.buyer_email || null, stripeRef: null, stripeMatched: false,
      amountCents: o.choice === "bundle" ? 4000 : 2500,
      createdAt: o.created_at, state: "awaiting payment match",
    };
    queues[o.choice].items.push(item);
  }
  for (const a of paid) {
    if (a.unlock_status === "audit_paid" && !a.report_sent) {
      queues.audit.items.push({
        source: "purchase", orderId: null, auditId: a.id,
        domain: a.domain, website: a.domain, storeType: a.store_type,
        buyerEmail: a.audit_buyer || null, stripeRef: a.audit_ref || null, stripeMatched: !!a.audit_ref,
        amountCents: a.audit_amount || 2500, createdAt: a.audit_at,
        state: "paid — report not sent",
      });
    }
    if (a.unlock_status === "bundle_paid" && (!a.report_sent || a.guide_status !== "delivered")) {
      queues.bundle.items.push({
        source: "purchase", orderId: null, auditId: a.id,
        domain: a.domain, website: a.domain, storeType: a.store_type,
        buyerEmail: a.bundle_buyer || null, stripeRef: a.bundle_ref || null, stripeMatched: !!a.bundle_ref,
        amountCents: a.bundle_amount || 4000, createdAt: a.bundle_at,
        state: !a.report_sent ? "paid — report not sent" : "paid — guide not sent",
      });
    }
    if (a.unlock_status === "guide_paid" && a.guide_status !== "delivered" && a.guide_buyer) {
      queues.guide.items.push({
        source: "purchase", orderId: null, auditId: a.id,
        domain: a.domain, website: a.domain, storeType: a.store_type,
        buyerEmail: a.guide_buyer || null, stripeRef: a.guide_ref || null, stripeMatched: !!a.guide_ref,
        amountCents: a.guide_amount || 2500, createdAt: a.guide_at,
        state: "paid — guide not sent",
      });
    }
  }
  for (const k of Object.keys(queues)) {
    queues[k].items.sort((x, y) => new Date(x.createdAt || 0) - new Date(y.createdAt || 0));
    queues[k].byEmail = byEmail(queues[k].items);
    queues[k].count = queues[k].items.length;
  }
  return queues;
}

// ---------- Resend metrics (account-level: HKL + Apex combined) ----------
function resendGet(path) {
  const key = process.env.RESEND_API_KEY || "";
  if (!key) return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = https.request({
      hostname: "api.resend.com", path, method: "GET",
      headers: { Authorization: "Bearer " + key, Accept: "application/json" },
    }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        try {
          const j = JSON.parse(body);
          if (res.statusCode !== 200) return resolve({ error: (j && j.message) || ("HTTP " + res.statusCode) });
          resolve(j);
        } catch (e) { resolve({ error: "bad response from Resend" }); }
      });
    });
    req.on("error", (e) => resolve({ error: String(e.message || e).slice(0, 120) }));
    req.setTimeout(10000, () => { req.destroy(new Error("timeout")); resolve({ error: "timeout" }); });
    req.end();
  });
}

// Group renewal/win-back candidates by (email, end_date, plan) so one
// person with several records (e.g. April Metcalf, 2x 2 TVs) gets ONE
// email listing every record + the combined total, instead of one email
// per record. Single-record groups behave exactly as before. Pure — no
// DB, no mailer — so it can be unit-tested directly. (Ryan 2026-11-06)
function groupRenewalRows(rows) {
  const groups = new Map();
  for (const r of rows) {
    const endIso = r.end_date.toISOString().slice(0, 10);
    const key = String(r.email || "").toLowerCase() + "|" + endIso + "|" + r.plan;
    if (!groups.has(key)) groups.set(key, { email: r.email, endIso: endIso, plan: r.plan, rows: [] });
    groups.get(key).rows.push(r);
  }
  return Array.from(groups.values());
}
// Sent touches for one row in the current end_date cycle. Same rule the
// handler used inline: a row with renewal_email_sent_for set but an empty
// touches list counts as having had the first touch (backfill for the old
// single-touch tracking).
function renewalSentTouches(r, endIso) {
  if (!r.renewal_email_sent_for) return [];
  if (r.renewal_email_sent_for.toISOString().slice(0, 10) !== endIso) return [];
  const st = String(r.renewal_touches_sent || "").split(",").filter(Boolean);
  return st.length ? st : [r.plan === "monthly" ? "5" : "15"];
}

function mountHome(app, authRequired) {
  const needPg = (req, res) => !pgEnabled() && noPg(res);

  // ---------- home summary: one number per card ----------
  app.get("/api/home", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const pool = getPool();
      const sites = store.loadSites();
      const openInvoices = [];
      let paidInvoices = 0;
      for (const s of sites) {
        for (const inv of (s.invoices || [])) {
          if (inv.status === "deleted") continue;
          if (inv.status === "open") openInvoices.push({ site: s.name, number: inv.number, due: inv.dueDate });
          if (inv.status === "paid") paidInvoices++;
        }
      }
      const queues = await buildQueues(pool);
      const { rows: ac } = await pool.query(
        "SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE score IS NOT NULL)::int AS scored FROM audits");
      // Ryan 2026-11-03: red "new order pending" badge = paid orders
      // awaiting his audit work (payment settled, report not yet sent).
      const { rows: np } = await pool.query(
        "SELECT COUNT(*)::int AS n FROM audit_orders WHERE status = 'paid' AND is_test = FALSE");
      const { rows: cc } = await pool.query("SELECT COUNT(*)::int AS n FROM customers");
      const { rows: lc } = await pool.query(
        "SELECT COUNT(*) FILTER (WHERE status = 'todo')::int AS todo, COUNT(*) FILTER (WHERE status = 'tracking')::int AS tracking FROM local_seo_items");
      const { rows: bc } = await pool.query(
        "SELECT COUNT(*) FILTER (WHERE status = 'pending')::int AS pending, COUNT(*) FILTER (WHERE status = 'live')::int AS live, COUNT(*) FILTER (WHERE status = 'down')::int AS down FROM bots");
      const { rows: mc } = await pool.query(
        "SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'draft')::int AS draft, COUNT(*) FILTER (WHERE status = 'live')::int AS live FROM mockups");
      const { rows: tc } = await pool.query(
        "SELECT COUNT(*)::int AS total, MIN(end_date)::text AS soonest_end FROM mrtv_customers");
      // Upcoming: rows still needing Ryan (scheduled / approved / held /
      // overdue). Same computation as the panel; the panel itself is
      // authoritative and refreshes invoice statuses on load.
      let upcomingOpen = null;
      try {
        const rows = computeRows(sites, loadApprovals(), loadReminderState());
        upcomingOpen = rows.filter((r) => ["scheduled", "approved", "held", "overdue"].includes(r.status)).length;
      } catch (e) { upcomingOpen = null; }
      res.json({
        sites: { total: sites.length },
        audits: {
          total: ac[0].total, scored: ac[0].scored, newOrders: np[0].n,
          queues: { audit: queues.audit.count, guide: queues.guide.count, bundle: queues.bundle.count },
        },
        invoices: { open: openInvoices.length, openList: openInvoices, paid: paidInvoices },
        upcoming: { open: upcomingOpen },
        customers: { total: cc[0].n },
        localSeo: { todo: lc[0].todo, tracking: lc[0].tracking },
        bots: { pending: bc[0].pending, live: bc[0].live, down: bc[0].down },
        mockups: { total: mc[0].total, draft: mc[0].draft, live: mc[0].live },
        mrtv: { total: tc[0].total, soonestEnd: tc[0].soonest_end },
      });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });

  // ---------- audit queues (counts live ONLY in the Audits detail) ----------
  app.get("/api/audits/queues", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      res.json(await buildQueues(getPool()));
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });

  // ---------- report preview (review before send — no email leaves) ----------
  app.get("/api/audits/:id/report/preview", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const pool = getPool();
      const { getAudit } = require("./audits");
      const { reportEmailBody } = require("./audit-billing");
      const audit = await getAudit(pool, req.params.id);
      if (!audit) return res.status(404).json({ error: "not found" });
      const { rows: p } = await pool.query(
        `SELECT buyer_email FROM audit_purchases WHERE audit_id = $1 AND kind = ANY($2) AND is_test = FALSE
         ORDER BY created_at DESC LIMIT 1`,
        [req.params.id, ["audit", "bundle"]]);
      const paid = !!p.length;
      res.json({
        paid,
        to: paid ? (p[0].buyer_email || null) : null,
        subject: "Your Tracking Health Score report — " + audit.maskedDomain,
        body: reportEmailBody(audit),
      });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });

  // ---------- customers ----------
  app.get("/api/customers", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const pool = getPool();
      const { rows: customers } = await pool.query(
        "SELECT id, display_name, contact_name, email, phone, notes, products, created_at FROM customers ORDER BY display_name ASC");
      const { rows: sites } = await pool.query(
        "SELECT id, customer_id, name, url, client_email FROM sites ORDER BY name ASC");
      const { rows: invs } = await pool.query(
        "SELECT site_id, status, amount_cents FROM invoices WHERE status != 'deleted'");
      const invBySite = {};
      for (const iv of invs) (invBySite[iv.site_id] = invBySite[iv.site_id] || []).push(iv);
      const siteByCustomer = {};
      for (const s of sites) {
        if (s.customer_id) (siteByCustomer[s.customer_id] = siteByCustomer[s.customer_id] || []).push(s);
      }
      const out = customers.map((c) => {
        const cs = siteByCustomer[c.id] || [];
        let openCount = 0, openCents = 0, pastCount = 0;
        for (const s of cs) {
          for (const iv of (invBySite[s.id] || [])) {
            if (iv.status === "open") { openCount++; openCents += iv.amount_cents || 0; }
            else if (iv.status === "paid" || iv.status === "void") pastCount++;
          }
        }
        // Sites whose client email matches but which were never linked to
        // the customer row (pre-migration strays) still count as "has".
        const stray = sites.filter((s) => !s.customer_id && c.email && s.client_email &&
          s.client_email.toLowerCase() === String(c.email).toLowerCase());
        const allSites = cs.concat(stray);
        return {
          id: c.id, displayName: c.display_name, contactName: c.contact_name,
          email: c.email, phone: c.phone, notes: c.notes, products: c.products || [],
          sites: allSites.map((s) => ({ id: s.id, name: s.name, url: s.url })),
          outstanding: { count: openCount, amountCents: openCents },
          before: { pastInvoices: pastCount },
        };
      });
      res.json({ total: out.length, customers: out, products: APEX_PRODUCTS });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });

  app.post("/api/customers", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const b = req.body || {};
      const name = cleanStr(b.display_name, 120);
      if (!name) return res.status(400).json({ error: "customer name required" });
      const email = cleanStr(b.email, 120);
      if (email && !isEmail(email)) return res.status(400).json({ error: "that email doesn't look right" });
      const products = Array.isArray(b.products)
        ? [...new Set(b.products.map((p) => cleanStr(p, 60)).filter((p) => APEX_PRODUCTS.includes(p)))] : [];
      const { rows } = await getPool().query(
        `INSERT INTO customers (display_name, contact_name, email, phone, notes, products)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, display_name, contact_name, email, phone, notes, products`,
        [name, cleanStr(b.contact_name, 60) || null, email || null,
         cleanStr(b.phone, 40) || null, cleanStr(b.notes, 1000) || null, products]);
      res.json({ ok: true, customer: rows[0] });
    } catch (e) {
      if (String(e.code) === "23505") return res.status(400).json({ error: "a customer with that email already exists" });
      res.status(500).json({ error: String(e.message || e).slice(0, 300) });
    }
  });

  app.put("/api/customers/:id", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const b = req.body || {};
      const sets = [], params = [];
      const put = (col, val) => { params.push(val); sets.push(col + " = $" + params.length); };
      if (b.display_name !== undefined) put("display_name", cleanStr(b.display_name, 120));
      if (b.contact_name !== undefined) put("contact_name", cleanStr(b.contact_name, 60) || null);
      if (b.email !== undefined) {
        const email = cleanStr(b.email, 120);
        if (email && !isEmail(email)) return res.status(400).json({ error: "that email doesn't look right" });
        put("email", email || null);
      }
      if (b.phone !== undefined) put("phone", cleanStr(b.phone, 40) || null);
      if (b.notes !== undefined) put("notes", cleanStr(b.notes, 1000) || null);
      if (b.products !== undefined) {
        put("products", Array.isArray(b.products)
          ? [...new Set(b.products.map((p) => cleanStr(p, 60)).filter((p) => APEX_PRODUCTS.includes(p)))] : []);
      }
      if (!sets.length) return res.status(400).json({ error: "nothing to update" });
      params.push(req.params.id);
      const { rows } = await getPool().query(
        `UPDATE customers SET ${sets.join(", ")}, updated_at = now() WHERE id = $${params.length}
         RETURNING id, display_name, contact_name, email, phone, notes, products`,
        params);
      if (!rows.length) return res.status(404).json({ error: "not found" });
      res.json({ ok: true, customer: rows[0] });
    } catch (e) {
      if (String(e.code) === "23505") return res.status(400).json({ error: "a customer with that email already exists" });
      res.status(500).json({ error: String(e.message || e).slice(0, 300) });
    }
  });

  // ---------- local SEO ----------
  app.get("/api/local-seo", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const { rows } = await getPool().query(
        "SELECT id, business_name, kind, status, flags, notes, created_at FROM local_seo_items ORDER BY created_at ASC");
      res.json({
        todo: rows.filter((r) => r.status === "todo"),
        tracking: rows.filter((r) => r.status === "tracking"),
      });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });
  app.post("/api/local-seo", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const b = req.body || {};
      const name = cleanStr(b.business_name, 120);
      if (!name) return res.status(400).json({ error: "business name required" });
      const kind = ["gbp", "local_seo", "other"].includes(b.kind) ? b.kind : "gbp";
      const { rows } = await getPool().query(
        "INSERT INTO local_seo_items (business_name, kind, flags, notes) VALUES ($1,$2,$3,$4) RETURNING id",
        [name, kind, b.flags && typeof b.flags === "object" ? b.flags : {}, cleanStr(b.notes, 1000) || ""]);
      res.json({ ok: true, id: rows[0].id });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });
  app.post("/api/local-seo/:id/done", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const { rowCount } = await getPool().query(
        "UPDATE local_seo_items SET status = 'tracking', updated_at = now() WHERE id = $1 AND status = 'todo'",
        [req.params.id]);
      if (!rowCount) return res.status(404).json({ error: "item not found or already tracking" });
      res.json({ ok: true, status: "tracking" });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });

  // ---------- bots ----------
  app.get("/api/bots", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const { rows } = await getPool().query(
        "SELECT id, company, name, platform, status, last_seen, notes, created_at FROM bots ORDER BY company ASC, name ASC");
      res.json({ bots: rows });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });
  app.post("/api/bots", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const b = req.body || {};
      const company = cleanStr(b.company, 120), name = cleanStr(b.name, 120);
      if (!company || !name) return res.status(400).json({ error: "company and bot name required" });
      const platform = ["telegram", "discord", "other"].includes(b.platform) ? b.platform : "telegram";
      const { rows } = await getPool().query(
        "INSERT INTO bots (company, name, platform, notes) VALUES ($1,$2,$3,$4) RETURNING id",
        [company, name, platform, cleanStr(b.notes, 1000) || ""]);
      res.json({ ok: true, id: rows[0].id });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });
  app.post("/api/bots/:id/status", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const st = String((req.body || {}).status || "");
      if (!["pending", "live", "down"].includes(st)) return res.status(400).json({ error: "status must be pending, live or down" });
      const { rowCount } = await getPool().query(
        "UPDATE bots SET status = $1, updated_at = now() WHERE id = $2", [st, req.params.id]);
      if (!rowCount) return res.status(404).json({ error: "not found" });
      res.json({ ok: true, status: st });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });

  // ---------- mock-ups ----------
  app.get("/api/mockups", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const { rows } = await getPool().query(
        "SELECT id, name, client, url, status, notes, created_at FROM mockups ORDER BY created_at ASC");
      res.json({ mockups: rows });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });
  app.post("/api/mockups", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const b = req.body || {};
      const name = cleanStr(b.name, 120);
      if (!name) return res.status(400).json({ error: "mock-up name required" });
      const { rows } = await getPool().query(
        "INSERT INTO mockups (name, client, url, notes) VALUES ($1,$2,$3,$4) RETURNING id",
        [name, cleanStr(b.client, 120) || null, cleanStr(b.url, 300) || null, cleanStr(b.notes, 1000) || ""]);
      res.json({ ok: true, id: rows[0].id });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });
  app.post("/api/mockups/:id/status", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const st = String((req.body || {}).status || "");
      if (!["draft", "changes", "approved", "live"].includes(st)) return res.status(400).json({ error: "status must be draft, changes, approved or live" });
      const { rowCount } = await getPool().query(
        "UPDATE mockups SET status = $1, updated_at = now() WHERE id = $2", [st, req.params.id]);
      if (!rowCount) return res.status(404).json({ error: "not found" });
      res.json({ ok: true, status: st });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });

  // ---------- M.R. TV ----------
  // Customer detail (Ryan 2026-11-01): one payload for the click-to-open
  // customer card — contact + plan + lines, payment history (ledger orders
  // matched by customer_id, falling back to the name string older rows
  // carry), and email history (login / renewal / win-back sends).
  app.get("/api/mrtv/customers/:id/detail", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const id = req.params.id;
      const c = await getPool().query(
        "SELECT id, name, email, cell, plan, start_date, end_date, notes, renewal_amount_cents, tv_count, package, adult_ok, lines, provisioned_at, needs_manual, created_at, order_code, archived_at, archive_reason, referred_by, referred_by_customer_id, referral_months_applied FROM mrtv_customers WHERE id = $1",
        [id]);
      if (!c.rows.length) return res.status(404).json({ error: "customer not found" });
      const r = c.rows[0];
      const today = nyToday();
      // Referrals (Ryan 2026-11-06): who referred this customer, and who they referred.
      let referrerName = null;
      if (r.referred_by_customer_id) {
        const { rows: rr } = await getPool().query("SELECT name FROM mrtv_customers WHERE id = $1", [r.referred_by_customer_id]);
        if (rr.length) referrerName = rr[0].name;
      }
      const { rows: refRows } = await getPool().query(
        "SELECT id, name, order_code, start_date, lines FROM mrtv_customers WHERE referred_by_customer_id = $1 ORDER BY start_date ASC", [id]);
      // Banked months count provisioned referrals only (Ryan 2026-11-30);
      // the referrals list below still names everyone who used the code.
      const refProvisioned = refRows.filter((x) => Array.isArray(x.lines) && x.lines.some((l) => l && !l.demo)).length;
      const customer = {
        id: r.id, name: r.name, email: r.email, cell: r.cell, plan: r.plan,
        startDate: r.start_date ? r.start_date.toISOString().slice(0, 10) : null,
        endDate: r.end_date ? r.end_date.toISOString().slice(0, 10) : null,
        daysLeft: mrtvDaysLeft(r, today),
        notes: r.notes,
        renewalAmountCents: r.renewal_amount_cents,
        tvCount: r.tv_count, package: r.package, adultOk: !!r.adult_ok,
        lines: Array.isArray(r.lines) ? r.lines : [],
        provisionedAt: r.provisioned_at ? r.provisioned_at.toISOString() : null,
        needsManual: r.needs_manual || "",
        orderCode: r.order_code || null,
        archivedAt: r.archived_at ? r.archived_at.toISOString().slice(0, 10) : null,
        archiveReason: r.archive_reason || null,
        referredBy: r.referred_by || null,
        referredByCustomerId: r.referred_by_customer_id || null,
        referrerName: referrerName,
        referralCount: refProvisioned,
        referralMonthsApplied: r.referral_months_applied || 0,
        referralMonthsBanked: Math.max(0, refProvisioned - (r.referral_months_applied || 0)),
        referrals: refRows.map((x) => ({ id: x.id, name: x.name, orderCode: x.order_code || null, startDate: x.start_date ? x.start_date.toISOString().slice(0, 10) : null })),
      };
      const ord = await getPool().query(
        "SELECT id, payload, note, created_at FROM mrtv_ledger_events WHERE kind = 'order' AND (payload->>'customer_id' = $1 OR (payload->>'customer_id' IS NULL AND payload->>'customer' = $2)) ORDER BY created_at ASC",
        [id, r.name]);
      const orders = ord.rows.map((o) => {
        const p = o.payload || {};
        return {
          id: o.id,
          at: o.created_at ? o.created_at.toISOString().slice(0, 10) : null,
          date: p.date || null,
          grossC: p.gross_c != null ? p.gross_c : null,
          feeC: p.fee_c != null ? p.fee_c : null,
          netC: p.net_c != null ? p.net_c : null,
          credits: p.credits != null ? p.credits : null,
          plan: p.plan || null,
          note: o.note || "",
        };
      });
      const em = await getPool().query(
        "SELECT kind, to_email, subject, ok, error, created_at FROM mrtv_email_log WHERE customer_id = $1 ORDER BY created_at DESC",
        [id]);
      const emails = em.rows.map((e) => ({
        kind: e.kind, to: e.to_email, subject: e.subject, ok: !!e.ok,
        error: e.error || null,
        at: e.created_at ? e.created_at.toISOString().slice(0, 19).replace("T", " ") : null,
      }));
      res.json({ ok: true, customer: customer, orders: orders, emails: emails });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });
  app.get("/api/mrtv/customers", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const today = nyToday();
      const { rows } = await getPool().query(
        "SELECT id, name, email, cell, plan, start_date, end_date, notes, renewal_amount_cents, tv_count, package, adult_ok, lines, provisioned_at, needs_manual, created_at, order_code, archived_at, archive_reason, source, payment_method, referred_by, referred_by_customer_id, referral_months_applied FROM mrtv_customers ORDER BY end_date ASC");
      // Referral counts (Ryan 2026-11-06): how many customers each person referred.
      // Only provisioned referrals count (Ryan 2026-11-30: an unpaid order
      // carrying a code must not bank a free month — same rule as the
      // auto-apply in mrtv-provision.js).
      const mrtvHasLiveLine = (r) => Array.isArray(r.lines) && r.lines.some((l) => l && !l.demo);
      const refCount = {};
      for (const r of rows) {
        if (r.referred_by_customer_id && mrtvHasLiveLine(r)) refCount[r.referred_by_customer_id] = (refCount[r.referred_by_customer_id] || 0) + 1;
      }
      res.json({
        customers: rows.map((r) => ({
          id: r.id, name: r.name, email: r.email, cell: r.cell, plan: r.plan,
          startDate: r.start_date ? r.start_date.toISOString().slice(0, 10) : null,
          endDate: r.end_date ? r.end_date.toISOString().slice(0, 10) : null,
          daysLeft: mrtvDaysLeft(r, today),
          notes: r.notes,
          renewalAmountCents: r.renewal_amount_cents,
          tvCount: r.tv_count, package: r.package, adultOk: !!r.adult_ok,
          lines: Array.isArray(r.lines) ? r.lines : [],
          provisionedAt: r.provisioned_at ? r.provisioned_at.toISOString() : null,
          needsManual: r.needs_manual || "",
          orderCode: r.order_code || null,
          source: r.source || "manual",
          paymentMethod: r.payment_method || null,
          archivedAt: r.archived_at ? r.archived_at.toISOString().slice(0, 10) : null,
          archiveReason: r.archive_reason || null,
          referredBy: r.referred_by || null,
          referredByCustomerId: r.referred_by_customer_id || null,
          referralCount: refCount[r.id] || 0,
          referralMonthsApplied: r.referral_months_applied || 0,
          referralMonthsBanked: Math.max(0, (refCount[r.id] || 0) - (r.referral_months_applied || 0)),
        })),
        invoiceRouteOpen: true,
        note: "Invoice route is still open: through the TV provider, or through Apex invoicing? Not decided yet.",
      });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });
  app.post("/api/mrtv/customers", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const b = req.body || {};
      const name = cleanStr(b.name, 120);
      if (!name) return res.status(400).json({ error: "customer name required" });
      const email = cleanStr(b.email, 120);
      if (email && !isEmail(email)) return res.status(400).json({ error: "that email doesn't look right" });
      const plan = b.plan === "monthly" ? "monthly" : (b.plan === "sixmonth" ? "sixmonth" : "yearly");
      const start = /^\d{4}-\d{2}-\d{2}$/.test(String(b.start_date || "")) ? b.start_date : nyToday();
      const end = plan === "monthly" ? addMonthsISO(start, 1) : (plan === "sixmonth" ? addMonthsISO(start, 6) : addYearsISO(start, 1));
      const amt = parseRenewalAmount(b.renewal_amount_cents);
      if (amt === false) return res.status(400).json({ error: "bad renewal amount" });
      const cell = cleanStr(b.cell, 40);
      const tvs = Math.max(1, Math.min(10, parseInt(b.tv_count, 10) || 1));
      const pkg = ["usa", "all", "custom"].indexOf(b.package) >= 0 ? b.package : "usa";
      const adult = b.adult_ok === true || b.adult_ok === "true" || b.adult_ok === 1;
      const { rows } = await getPool().query(
        "INSERT INTO mrtv_customers (name, email, cell, plan, start_date, end_date, notes, renewal_amount_cents, tv_count, package, adult_ok) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, start_date, end_date",
        [name, email || null, cell || null, plan, start, end, cleanStr(b.notes, 1000) || "", amt, tvs, pkg, adult]);
      const newCode = "MR-" + String(rows[0].id).slice(0, 8).toUpperCase();
      await getPool().query("UPDATE mrtv_customers SET order_code = $1 WHERE id = $2", [newCode, rows[0].id]);
      res.json({
        ok: true, id: rows[0].id,
        startDate: rows[0].start_date.toISOString().slice(0, 10),
        endDate: rows[0].end_date.toISOString().slice(0, 10),
        daysLeft: daysBetween(nyToday(), rows[0].end_date.toISOString().slice(0, 10)),
      });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });
  // Update an M.R. TV customer (name, email, plan, dates, notes). Any subset.
  // NOTE: this is the LIVE PATCH handler — mountHome registers it before
  // mountMrtvProvision, so a same-path handler in mrtv-provision.js never
  // runs (removed 2026-11-11; it had shadowed itself). TV count is locked
  // once panel lines exist (it must match the panel lines).
  app.patch("/api/mrtv/customers/:id", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const b = req.body || {};
      const sets = [], vals = [];
      const push = (col, v) => { vals.push(v); sets.push(col + " = $" + vals.length); };
      let hasLines = false;
      if (b.tv_count !== undefined) {
        const { rows: lr } = await getPool().query("SELECT lines FROM mrtv_customers WHERE id = $1", [req.params.id]);
        if (!lr.length) return res.status(404).json({ error: "customer not found" });
        hasLines = Array.isArray(lr[0].lines) && lr[0].lines.length > 0;
      }
      if (b.name !== undefined) {
        const name = cleanStr(b.name, 120);
        if (!name) return res.status(400).json({ error: "customer name required" });
        push("name", name);
      }
      if (b.email !== undefined) {
        const email = cleanStr(b.email, 120);
        if (email && !isEmail(email)) return res.status(400).json({ error: "that email doesn't look right" });
        push("email", email || null);
      }
      if (b.plan !== undefined) push("plan", b.plan === "monthly" ? "monthly" : (b.plan === "sixmonth" ? "sixmonth" : "yearly"));
      const iso = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null;
      if (b.start_date !== undefined) { const s = iso(b.start_date); if (!s) return res.status(400).json({ error: "bad start_date" }); push("start_date", s); }
      if (b.end_date !== undefined) { const s = iso(b.end_date); if (!s) return res.status(400).json({ error: "bad end_date" }); push("end_date", s); }
      if (b.notes !== undefined) push("notes", cleanStr(b.notes, 1000) || "");
      if (b.renewal_amount_cents !== undefined) {
        const amt = parseRenewalAmount(b.renewal_amount_cents);
        if (amt === false) return res.status(400).json({ error: "bad renewal amount" });
        push("renewal_amount_cents", amt);
      }
      if (b.cell !== undefined) push("cell", cleanStr(b.cell, 40) || null);
      if (b.order_code !== undefined) push("order_code", cleanStr(b.order_code, 24) || null);
      if (b.tv_count !== undefined) {
        if (hasLines) return res.status(400).json({ error: "TV count can't be edited after lines exist" });
        const tvs = Math.max(1, Math.min(10, parseInt(b.tv_count, 10) || 1));
        push("tv_count", tvs);
      }
      if (b.package !== undefined) {
        if (["usa", "all", "custom"].indexOf(b.package) < 0) return res.status(400).json({ error: "bad package" });
        push("package", b.package);
      }
      if (b.adult_ok !== undefined) push("adult_ok", !!b.adult_ok);
      if (b.email_opt_out !== undefined) {
        // Broadcast opt-out toggle (CAN-SPAM, 2026-12-16). Column may not
        // exist yet if schema.sql was never re-applied; ensure it first.
        await require("./mrtv-provision").ensureEmailOptOutColumn();
        push("email_opt_out", !!b.email_opt_out);
      }
      if (b.needs_manual !== undefined) push("needs_manual", cleanStr(b.needs_manual, 500) || "");
      if (b.referred_by_code !== undefined) {
        // Referral linking (Ryan 2026-11-14): link/unlink this customer to a
        // referrer by their order code, same normalization as the website
        // webhook (uppercase, strip anything not [A-Z0-9-]). A link earns the
        // referrer one banked free month per linked customer; months already
        // applied can never be pulled back, so clear/replace is refused once
        // the current referrer has referral_months_applied > 0.
        const { rows: cur } = await getPool().query(
          "SELECT id, archived_at, referred_by, referred_by_customer_id FROM mrtv_customers WHERE id = $1", [req.params.id]);
        if (!cur.length) return res.status(404).json({ error: "customer not found" });
        const me = cur[0];
        if (me.archived_at) return res.status(400).json({ error: "archived customers can't change their referral link" });
        const code = b.referred_by_code === null ? "" : String(b.referred_by_code).toUpperCase().replace(/[^A-Z0-9-]/g, "");
        const curRefApplied = async () => {
          if (!me.referred_by_customer_id) return 0;
          const { rows: rr } = await getPool().query(
            "SELECT referral_months_applied FROM mrtv_customers WHERE id = $1", [me.referred_by_customer_id]);
          return rr.length ? (rr[0].referral_months_applied || 0) : 0;
        };
        if (!code) {
          if (await curRefApplied() > 0)
            return res.status(400).json({ error: "can't unlink: the referrer already used free months from this referral" });
          push("referred_by", null);
          push("referred_by_customer_id", null);
        } else {
          const { rows: m } = await getPool().query(
            "SELECT id, order_code, archived_at FROM mrtv_customers WHERE UPPER(order_code) = $1 LIMIT 1", [code]);
          if (!m.length) return res.status(400).json({ error: "no customer has order code " + code });
          const ref = m[0];
          if (ref.id === me.id) return res.status(400).json({ error: "a customer can't refer themself" });
          if (ref.archived_at) return res.status(400).json({ error: "that referrer is archived" });
          if (me.referred_by_customer_id && me.referred_by_customer_id !== ref.id && await curRefApplied() > 0)
            return res.status(400).json({ error: "can't re-link: the current referrer already used free months from this referral" });
          push("referred_by", ref.order_code);
          push("referred_by_customer_id", ref.id);
        }
      }
      if (!sets.length) return res.status(400).json({ error: "nothing to update" });
      vals.push(req.params.id);
      const { rows } = await getPool().query(
        "UPDATE mrtv_customers SET " + sets.join(", ") + " WHERE id = $" + vals.length +
        " RETURNING id, name, email, plan, start_date, end_date", vals);
      if (!rows.length) return res.status(404).json({ error: "customer not found" });
      const r0 = rows[0], today = nyToday();
      res.json({ ok: true, id: r0.id, name: r0.name, email: r0.email, plan: r0.plan,
        startDate: r0.start_date ? r0.start_date.toISOString().slice(0, 10) : null,
        endDate: r0.end_date ? r0.end_date.toISOString().slice(0, 10) : null,
        daysLeft: r0.end_date ? daysBetween(today, r0.end_date.toISOString().slice(0, 10)) : null });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });

  // (Renew endpoint moved to db/mrtv-provision.js 2026-11-01: one-tap renewal
  // now renews panel lines + rolls the date + posts the ledger order.)

  // Delete an M.R. TV customer (Ryan 2026-10-29: dormant cleanup after 45
  // days past end). Dashboard record only: their panel lines are untouched
  // (they expire on their own) and ledger history stays as-is.
  app.delete("/api/mrtv/customers/:id", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const { rowCount } = await getPool().query("DELETE FROM mrtv_customers WHERE id = $1", [req.params.id]);
      if (!rowCount) return res.status(404).json({ error: "customer not found" });
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });

  // Archive / restore an M.R. TV customer (Ryan 2026-11-01): expired or
  // refunded customers are archived instead of deleted — kept for future
  // win-back. reason: 'expired' | 'refunded' | 'manual'.
  app.post("/api/mrtv/customers/:id/archive", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const b = req.body || {};
      const reason = ["expired", "refunded", "manual"].indexOf(b.reason) >= 0 ? b.reason : "manual";
      const { rows } = await getPool().query(
        "UPDATE mrtv_customers SET archived_at = now(), archive_reason = $1 WHERE id = $2 RETURNING id, name",
        [reason, req.params.id]);
      if (!rows.length) return res.status(404).json({ error: "customer not found" });
      res.json({ ok: true, id: rows[0].id, name: rows[0].name, reason: reason });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });
  app.post("/api/mrtv/customers/:id/restore", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const { rows } = await getPool().query(
        "UPDATE mrtv_customers SET archived_at = NULL, archive_reason = NULL WHERE id = $1 RETURNING id, name",
        [req.params.id]);
      if (!rows.length) return res.status(404).json({ error: "customer not found" });
      res.json({ ok: true, id: rows[0].id, name: rows[0].name });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });

  // M.R. TV renewal invoice automation (Ryan 2026-10-29: "Build it!").
  // Fires 5 days before a monthly renewal, 15 days before a yearly one.
  // One email per (customer, end_date) cycle — deduped via
  // renewal_email_sent_for, so re-runs are safe. Sends from the dashboard's
  // SMTP as M.R. TV with Reply-To tv@watchmrtv.com. Auth prefers the TV
  // mailbox credential (TV_SMTP_USER/TV_SMTP_PASS), falling back to the
  // shared SMTP_* credential.
  // The email carries the renewal amount + Cash App link; Ryan marks paid
  // in the tracker when the money lands, then hits "Renewal paid".
  function mrtvMailer() {
    const user = process.env.TV_SMTP_USER || process.env.SMTP_USER;
    const pass = process.env.TV_SMTP_PASS || process.env["SMTP_" + "PASS"];
    if (!process.env.SMTP_HOST || !user || !pass) return null;
    const nodemailer = require("nodemailer");
    return nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 465),
      secure: Number(process.env.SMTP_PORT || 465) === 465,
      auth: { user: user, pass: pass },
    });
  }
  function fmtLongDate(iso) {
    const p = String(iso || "").split("-");
    const mon = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][Number(p[1]) - 1] || "";
    return mon + " " + Number(p[2]) + ", " + p[0];
  }
  // Win-back nudge (Ryan 2026-10-29): one automatic email at day 21 past
  // end for dormant customers who never renewed. Segmented offer, expires
  // day 30 (stated in the email). No codes — the email is the coupon; Ryan
  // applies the discount when the Cash App money lands ("Renewal paid" +
  // manual sale at the discounted amount).
  function winbackOffer(r) {
    const amt = r.renewal_amount_cents;
    if (r.plan === "monthly") {
      const off = Math.round(amt / 2);
      return {
        subject: "We'd love you back — 50% off your next month",
        headline: "50% off your next month",
        detail: "Come back for " + fmtCents(off) + " instead of " + fmtCents(amt) + " — one month at half price, then back to " + fmtCents(amt) + "/month after that.",
        payLine: "Pay " + fmtCents(off) + " here: " + cashAppUrl(off),
        payCents: off,
      };
    }
    const offAmt = Math.max(0, amt - 1000);
    if ((r.tv_count || 1) >= 4) {
      return {
        subject: "A comeback deal: $10 off + a free extra connection",
        headline: "$10 off your yearly renewal + one free extra connection",
        detail: "Renew for " + fmtCents(offAmt) + " instead of " + fmtCents(amt) + ", and I'll throw in an extra connection free for the whole year.",
        payLine: "Pay " + fmtCents(offAmt) + " here: " + cashAppUrl(offAmt),
        payCents: offAmt,
      };
    }
    return {
      subject: "A comeback deal: $10 off your yearly renewal",
      headline: "$10 off your yearly renewal",
      detail: "Renew for " + fmtCents(offAmt) + " instead of " + fmtCents(amt) + ".",
      payLine: "Pay " + fmtCents(offAmt) + " here: " + cashAppUrl(offAmt),
        payCents: offAmt,
    };
  }
  app.post("/api/mrtv/renewals/run", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const today = nyToday();
      // ---- referral free months (Ryan 2026-11-06): auto-apply banked months
      // 30 days before expiry. Runs FIRST so the renewal touches below are
      // computed against the extended end_date.
      let referral = { applied: [], skipped: [], errors: [] };
      try {
        referral = await require("./mrtv-provision").applyReferralMonths();
      } catch (e) {
        referral.errors.push("applyReferralMonths: " + String(e.message || e).slice(0, 200));
      }
      const { rows } = await getPool().query(
        "SELECT id, name, email, plan, end_date, tv_count, renewal_amount_cents, renewal_email_sent_for, renewal_touches_sent, order_code, payment_method, telegram_chat_id " +
        "FROM mrtv_customers WHERE renewal_amount_cents IS NOT NULL AND end_date IS NOT NULL");
      const mailer = mrtvMailer();
      let sent = 0, skipped = 0;
      const errors = [];
      // Renewal touches (Ryan 2026-11-01): monthly = 5 days out; yearly =
      // 15 days + 3 days out. Each touch sends once per end_date cycle —
      // touches only count when renewal_email_sent_for matches the current
      // cycle, so a renewed end_date starts fresh automatically.
      // Rows due at a touch today are grouped by (email, end_date, plan)
      // first (see groupRenewalRows): one person, several records → ONE
      // email covering every record + the combined total. Dedup is per
      // group: a touch is skipped only when every record in the group
      // already got it.
      const due = rows.filter(function (r) {
        const endIso = r.end_date.toISOString().slice(0, 10);
        const dl = daysBetween(today, endIso);
        const touches = r.plan === "monthly" ? [5] : [15, 3];
        return touches.indexOf(dl) >= 0;
      });
      for (const g of groupRenewalRows(due)) {
        const dl = daysBetween(today, g.endIso);
        const allSent = g.rows.every(function (r) { return renewalSentTouches(r, g.endIso).indexOf(String(dl)) >= 0; });
        if (allSent) { skipped += g.rows.length; continue; }
        if (!g.email) { g.rows.forEach(function (r) { errors.push(r.name + ": no email on file"); }); continue; }
        if (!mailer) { errors.push("SMTP not configured on server"); break; }
        const first = String(g.rows[0].name || "").split(" ")[0] || "there";
        const totalC = g.rows.reduce(function (s, r) { return s + (r.renewal_amount_cents || 0); }, 0);
        const total = fmtCents(totalC);
        const codes = [];
        g.rows.forEach(function (r) { if (r.order_code && codes.indexOf(r.order_code) < 0) codes.push(r.order_code); });
        const methods = g.rows.map(function (r) { return String(r.payment_method || "").toLowerCase(); });
        const paidBy = function (needle) { return methods.some(function (m) { return m.indexOf(needle) >= 0; }); };
        let altPayText = "", altPayHtml = "";
        if (paidBy("zelle")) {
          altPayText += "Paid by Zelle last time? You can pay by Zelle again — same as before.\n";
          altPayHtml += "<p>Paid by Zelle last time? You can pay by Zelle again — same as before.</p>";
        }
        if (paidBy("crypto") || paidBy("coin") || paidBy("usdc") || paidBy("bitcoin") || paidBy("btc")) {
          altPayText += "Paid with crypto last time? You can pay with crypto again — just reply to this email first and I'll confirm the wallet before you send.\n";
          altPayHtml += "<p>Paid with crypto last time? You can pay with crypto again — just reply to this email first and I'll confirm the wallet before you send.</p>";
        }
        const noteRuleText = codes.length ? "IMPORTANT: Put ONLY your account number in the Cash App note — nothing else. Anything extra in the note and the payment will be canceled.\n" : "";
        const codeBoxHtml = codes.map(function (c) {
          return "<div style=\"border:2px solid #888;border-radius:10px;padding:12px;margin:12px 0;text-align:center\">" +
            "<div style=\"font-size:13px\">Your account number — tap and hold to copy:</div>" +
            "<div style=\"font-family:monospace;font-size:24px;font-weight:700;letter-spacing:1px\">" + escapeHtml(c) + "</div></div>";
        }).join("");
        const noteRuleHtml = codes.length ? codeBoxHtml + "<p><strong>Important:</strong> Put ONLY your account number in the Cash App note — nothing else. Anything extra in the note and the payment will be canceled.</p>" : "";
        let text, html;
        if (g.rows.length === 1) {
          const r = g.rows[0];
          text =
            "Hi " + first + ",\n\n" +
            "Your M.R. TV plan (" + r.plan + ") renews on " + fmtLongDate(g.endIso) + " — " + dl + " days from now.\n\n" +
            "Amount due: " + total + "\n" +
            (codes.length ? "Your account number: " + codes[0] + "\n" : "") +
            "Pay here: " + cashAppUrl(totalC) + "\n" +
            noteRuleText +
            altPayText + "\n" +
            "Just reply to this email once you've paid and I'll get you extended.\n\n" +
            "Thanks,\nM.R. TV";
          html =
            "<p>Hi " + escapeHtml(first) + ",</p>" +
            "<p>Your M.R. TV plan (" + escapeHtml(r.plan) + ") renews on " + escapeHtml(fmtLongDate(g.endIso)) + " — " + dl + " days from now.</p>" +
            "<p><strong>Amount due: " + escapeHtml(total) + "</strong></p>" +
            payButtonHtml(totalC) +
            noteRuleHtml +
            altPayHtml +
            "<p>Just reply to this email once you've paid and I'll get you extended.</p>" +
            "<p>Thanks,<br>M.R. TV</p>";
        } else {
          const lines = g.rows.map(function (r) {
            const n = r.tv_count || 1;
            return "• " + n + " TV" + (n > 1 ? "s" : "") + " (" + r.plan + ") — " + fmtCents(r.renewal_amount_cents) + (r.order_code ? " — account " + r.order_code : "");
          }).join("\n");
          const linesHtml = g.rows.map(function (r) {
            const n = r.tv_count || 1;
            return "<li>" + n + " TV" + (n > 1 ? "s" : "") + " (" + escapeHtml(r.plan) + ") — " + escapeHtml(fmtCents(r.renewal_amount_cents)) + (r.order_code ? " — account " + escapeHtml(r.order_code) : "") + "</li>";
          }).join("");
          text =
            "Hi " + first + ",\n\n" +
            "Your M.R. TV plans renew on " + fmtLongDate(g.endIso) + " — " + dl + " days from now.\n\n" +
            lines + "\n\n" +
            "Total due: " + total + "\n" +
            "Pay here: " + cashAppUrl(totalC) + "\n" +
            noteRuleText +
            altPayText + "\n" +
            "Just reply to this email once you've paid and I'll get you extended.\n\n" +
            "Thanks,\nM.R. TV";
          html =
            "<p>Hi " + escapeHtml(first) + ",</p>" +
            "<p>Your M.R. TV plans renew on " + escapeHtml(fmtLongDate(g.endIso)) + " — " + dl + " days from now.</p>" +
            "<ul>" + linesHtml + "</ul>" +
            "<p><strong>Total due: " + escapeHtml(total) + "</strong></p>" +
            payButtonHtml(totalC) +
            noteRuleHtml +
            altPayHtml +
            "<p>Just reply to this email once you've paid and I'll get you extended.</p>" +
            "<p>Thanks,<br>M.R. TV</p>";
        }
        try {
          const info = await mailer.sendMail({
            from: "M.R. TV <tv@watchmrtv.com>",
            replyTo: "tv@watchmrtv.com",
            to: g.email,
            subject: "Your M.R. TV renews in " + dl + " days",
            text: text,
            html: html,
          });
          for (const r of g.rows) {
            const st = renewalSentTouches(r, g.endIso);
            await getPool().query("UPDATE mrtv_customers SET renewal_email_sent_for = $1, renewal_touches_sent = $2 WHERE id = $3",
              [g.endIso, st.concat([String(dl)]).join(","), r.id]);
            try { await require("./mrtv-provision").logEmail({ kind: "renewal", customerId: r.id, to: g.email, subject: "Your M.R. TV renews in " + dl + " days", info: info, ok: true }); } catch (le) { console.error("email log", le.message); }
            // Bot twin of the renewal email (Ryan 2026-11-28): customers
            // the bot can reach get the same heads-up as a Telegram DM.
            // Fires inside the email-success branch so the touch dedup
            // covers both — a failed DM is logged, never retried by a
            // second email.
            if (r.telegram_chat_id) {
              try {
                await require("./mrtv-provision").sendCustomerTgDm(r.telegram_chat_id,
                  "⏰ Hi " + String(r.name || "").split(" ")[0] + " — your M.R. TV renews in " + dl + " days (" + fmtLongDate(g.endIso) + ").\n\n" +
                  (r.tv_count || 1) + " TV" + ((r.tv_count || 1) > 1 ? "s" : "") + ", " + r.plan + " — " + fmtCents(r.renewal_amount_cents) + "\n" +
                  "Pay here: " + cashAppUrl(r.renewal_amount_cents) + "\n\n" +
                  "Put ONLY your account number in the Cash App note — nothing else. Anything extra in the note and the payment will be canceled.\n" +
                  (r.order_code ? "Tap to copy:\n" + r.order_code + "\n\n" : "\n") +
                  "Questions? Reply here or email tv@watchmrtv.com");
              } catch (te) { console.error("renewal DM", te.message); }
            }
          }
          sent += g.rows.length;
        } catch (e) {
          const em = String(e.message || e).slice(0, 120);
          g.rows.forEach(function (r) { errors.push(r.name + ": " + em); });
          for (const r of g.rows) {
            try { await require("./mrtv-provision").logEmail({ kind: "renewal", customerId: r.id, to: g.email, subject: "Your M.R. TV renews in " + dl + " days", ok: false, error: em }); } catch (le) { console.error("email log", le.message); }
          }
        }
      }
      // ---- win-back nudges: one email at day 21 past end ----
      // Dormant customers who never renewed get a segmented comeback offer
      // that expires day 30 (stated in the email). Deduped per
      // (customer, end_date) via winback_sent_for. After day 30: silence;
      // day 31: auto-archived as 'expired' (kept for future win-back).
      const wbq = await getPool().query(
        "SELECT id, name, email, plan, end_date, tv_count, renewal_amount_cents, winback_sent_for " +
        "FROM mrtv_customers WHERE end_date IS NOT NULL");
      let wbSent = 0, wbSkipped = 0;
      const wbErrors = [];
      // Grouped the same way as renewals (see groupRenewalRows): one
      // person, several records, same end date → one comeback email, with
      // the offer computed on the combined TVs + amount.
      const wbDue = wbq.rows.filter(function (r) {
        return daysBetween(today, r.end_date.toISOString().slice(0, 10)) === -21;
      });
      for (const g of groupRenewalRows(wbDue)) {
        const endIso = g.endIso;
        const allSent = g.rows.every(function (r) {
          return r.winback_sent_for && r.winback_sent_for.toISOString().slice(0, 10) === endIso;
        });
        if (allSent) { wbSkipped += g.rows.length; continue; }
        if (!g.email) { g.rows.forEach(function (r) { wbErrors.push(r.name + ": no email on file"); }); continue; }
        const noAmt = g.rows.filter(function (r) { return r.renewal_amount_cents === null || r.renewal_amount_cents === undefined; });
        if (noAmt.length) { noAmt.forEach(function (r) { wbErrors.push(r.name + ": no renewal amount on file"); }); continue; }
        if (!mailer) { wbErrors.push("SMTP not configured on server"); break; }
        const combined = {
          plan: g.plan,
          tv_count: g.rows.reduce(function (s, r) { return s + (r.tv_count || 1); }, 0),
          renewal_amount_cents: g.rows.reduce(function (s, r) { return s + (r.renewal_amount_cents || 0); }, 0),
        };
        const offer = winbackOffer(combined);
        const wbCodes = [];
        g.rows.forEach(function (r) { if (r.order_code && wbCodes.indexOf(r.order_code) < 0) wbCodes.push(r.order_code); });
        const wbCodeBoxHtml = wbCodes.map(function (c) {
          return "<div style=\"border:2px solid #888;border-radius:10px;padding:12px;margin:12px 0;text-align:center\">" +
            "<div style=\"font-size:13px\">Your account number — tap and hold to copy:</div>" +
            "<div style=\"font-family:monospace;font-size:24px;font-weight:700;letter-spacing:1px\">" + escapeHtml(c) + "</div></div>";
        }).join("");
        const wbNoteHtml = wbCodes.length ? wbCodeBoxHtml + "<p><strong>Important:</strong> Put ONLY your account number in the Cash App note — nothing else. Anything extra in the note and the payment will be canceled.</p>" : "";
        const wbNoteText = wbCodes.length ? "IMPORTANT: Put ONLY your account number (" + wbCodes.join(", ") + ") in the Cash App note — nothing else. Anything extra in the note and the payment will be canceled.\n\n" : "";
        const first = String(g.rows[0].name || "").split(" ")[0] || "there";
        const expiryIso = addDaysISO(endIso, 30);
        const subject = offer.subject;
        const planWord = g.rows.length > 1 ? "plans" : "plan";
        const text =
          "Hi " + first + ",\n\n" +
          "It's been a few weeks since your M.R. TV " + planWord + " ended, and I'd love to have you back.\n\n" +
          "Here's a comeback offer, just for you: " + offer.headline + ".\n" +
          offer.detail + "\n\n" +
          "This offer expires " + fmtLongDate(expiryIso) + " — after that it's gone.\n\n" +
          offer.payLine + "\n\n" +
          wbNoteText +
          "Just reply to this email once you've paid and I'll get you set back up.\n\n" +
          "Thanks,\nM.R. TV";
        const html =
          "<p>Hi " + escapeHtml(first) + ",</p>" +
          "<p>It's been a few weeks since your M.R. TV " + planWord + " ended, and I'd love to have you back.</p>" +
          "<p>Here's a comeback offer, just for you: <strong>" + escapeHtml(offer.headline) + "</strong>.<br>" + escapeHtml(offer.detail) + "</p>" +
          "<p>This offer expires " + escapeHtml(fmtLongDate(expiryIso)) + " — after that it's gone.</p>" +
          payButtonHtml(offer.payCents) +
          wbNoteHtml +
          "<p>Just reply to this email once you've paid and I'll get you set back up.</p>" +
          "<p>Thanks,<br>M.R. TV</p>";
        try {
          const info = await mailer.sendMail({
            from: "M.R. TV <tv@watchmrtv.com>",
            replyTo: "tv@watchmrtv.com",
            to: g.email,
            subject: subject,
            text: text,
            html: html,
          });
          for (const r of g.rows) {
            await getPool().query("UPDATE mrtv_customers SET winback_sent_for = $1 WHERE id = $2", [endIso, r.id]);
            try { await require("./mrtv-provision").logEmail({ kind: "winback", customerId: r.id, to: g.email, subject: subject, info: info, ok: true }); } catch (le) { console.error("email log", le.message); }
          }
          wbSent += g.rows.length;
        } catch (e) {
          const em = String(e.message || e).slice(0, 120);
          g.rows.forEach(function (r) { wbErrors.push(r.name + ": " + em); });
          for (const r of g.rows) {
            try { await require("./mrtv-provision").logEmail({ kind: "winback", customerId: r.id, to: g.email, subject: subject, ok: false, error: em }); } catch (le) { console.error("email log", le.message); }
          }
        }
      }
      // ---- auto-archive (Ryan 2026-11-01): the win-back offer expires day 30.
      // Day 31+ past end with no renewal → archived as 'expired' (kept for
      // future win-back). Replaces the old day-45 delete rule.
      const arch = await getPool().query(
        "UPDATE mrtv_customers SET archived_at = now(), archive_reason = 'expired' " +
        "WHERE archived_at IS NULL AND end_date IS NOT NULL AND end_date < CURRENT_DATE - INTERVAL '31 days' " +
        "RETURNING id, name");
      res.json({ ok: true, sent: sent, skipped: skipped, errors: errors,
        referral: referral,
        winback: { sent: wbSent, skipped: wbSkipped, errors: wbErrors },
        archived: arch.rows.map((r) => ({ id: r.id, name: r.name })) });
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });
  // Event-sourced tracker: four boxes + credits remaining, derived by
  // replaying ledger events. Lives in the M.R. TV card detail.
  try { require("./mrtv-ledger").mountMrtvLedger(app, authRequired); }
  catch (e) { console.error("mrtv-ledger mount", e.message); }
  // One-click provisioning: panel line creates, login email, ledger fire.
  try { require("./mrtv-provision").mountMrtvProvision(app, authRequired); }
  catch (e) { console.error("mrtv-provision mount", e.message); }
  // Telegram Mini App (watchmrtv.com/tg-app): customer-facing auth, orders,
  // add-TV and renewals. Public routes (initData / signed-token gated).
  try { require("./mrtv-tg-app").mountMrtvTgApp(app, authRequired); }
  catch (e) { console.error("mrtv-tg-app mount", e.message); }

  // ---------- email stats ----------
  app.get("/api/email/stats", authRequired, async (req, res) => {
    try {
      if (needPg(req, res)) return;
      const pool = getPool();
      const today = nyToday(), monthStart = nyMonthStart();
      // MONTHLY RESET (Ryan 2026-10-28): every count here is for the
      // CURRENT month only — the 1st to today — never an all-time total.
      // The month label + reset date ride along so the card can say so.
      const monthLabel = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York", month: "long", year: "numeric" });
      const resetsOn = addMonthsISO(monthStart, 1);
      // Dashboard's own sends, from PG (these go out via MXroute SMTP,
      // not Resend — so they are NOT in the Resend numbers below).
      const { rows: d } = await pool.query(
        `SELECT COUNT(*) FILTER (WHERE delivered_at::date = $1::date AND is_test = FALSE)::int AS today,
                COUNT(*) FILTER (WHERE delivered_at >= $2::date AND is_test = FALSE)::int AS month
         FROM audit_deliveries`,
        [today, monthStart]);
      const { rows: iv } = await pool.query(
        `SELECT COUNT(*) FILTER (WHERE sent_at::date = $1::date)::int AS today,
                COUNT(*) FILTER (WHERE sent_at >= $2::date)::int AS month
         FROM invoices WHERE sent_at IS NOT NULL`,
        [today, monthStart]);
      const out = {
        resendConfigured: !!(process.env.RESEND_API_KEY || ""),
        resend: null, resendError: null,
        monthLabel, resetsOn,
        // Headline number = this month's sends, resetting on the 1st.
        // The account's all-time total is never shown here.
        dashboard: {
          auditEmails: { today: d[0].today, month: d[0].month },
          invoiceEmails: { today: iv[0].today, month: iv[0].month },
          note: "Dashboard invoice + audit emails send via MXroute SMTP (hello@), not Resend — they are counted here, not in the Resend numbers.",
        },
        // No API exposes the account's monthly quota; the limit stays
        // blank rather than guessed. Free = 3,000/mo + 100/day, paid
        // tiers differ — check the Resend dashboard for this account.
        limit: null,
        limitNote: "Resend has no API for the account's monthly quota — check the Resend dashboard for the limit on this account.",
      };
      if (out.resendConfigured) {
        const q = (s, e) => "/emails/metrics?start_date=" + s + "&end_date=" + e +
          "&timezone=America%2FNew_York&metrics=sent%2Cdelivered%2Cbounced%2Cfailed";
        const [t, m] = await Promise.all([resendGet(q(today, today)), resendGet(q(monthStart, today))]);
        if ((t && t.error) || (m && m.error)) {
          out.resendError = (t && t.error) || (m && m.error);
        } else {
          const tot = (j) => (j && j.totals) || {};
          out.resend = {
            // Account-level: HKL + Apex API sends combined (one account).
            today: { sent: tot(t).sent ?? null, delivered: tot(t).delivered ?? null, bounced: tot(t).bounced ?? null, failed: tot(t).failed ?? null },
            month: { sent: tot(m).sent ?? null, delivered: tot(m).delivered ?? null, bounced: tot(m).bounced ?? null, failed: tot(m).failed ?? null },
            combinedNote: "Resend account-level — HKL + Apex API sends combined (one shared Resend account).",
          };
        }
      }
      res.json(out);
    } catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
  });
}

module.exports = { mountHome, buildQueues, APEX_PRODUCTS, groupRenewalRows, renewalSentTouches };
