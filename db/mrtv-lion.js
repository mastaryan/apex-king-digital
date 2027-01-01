// Lion panel (StreamHut .live) API client — M.R. TV second provider (2026-12-28).
// Panel API Keys page (Ryan screenshot 2026-12-28): base /api/v1, headers
// X-Api-Key + X-Api-Secret. Both live ONLY in Render env LION_API_KEY/LION_API_SECRET.
// Credit math differs from TVDeluxe: 1 credit = 1 year, 0.1 = 1 month.
"use strict";

const LION_SERVER = "http://lion.watchmrtv.com";
function lionKey() { return process.env.LION_API_KEY || ""; }
function lionSecret() { return process.env.LION_API_SECRET || ""; }
function lionConfigured() { return !!(lionKey() && lionSecret()); }
function lionBase() { return (process.env.LION_API_BASE || "https://lion2.bycdn.network/api/v1").replace(/\/$/, ""); }
function lionCreditsFor(plan, tvs) {
  const per = plan === "monthly" ? 0.1 : (plan === "sixmonth" ? 0.6 : 1);
  return Math.round(per * Math.max(1, tvs || 1) * 10) / 10;
}

async function lionCall(method, path, body) {
  const key = lionKey(), secret = lionSecret();
  if (!key || !secret) {
    const e = new Error("LION_API_KEY / LION_API_SECRET not set in the Render env — copy both from the Lion panel API Keys page, set them on Render, then redeploy.");
    e.code = "NO_LION_KEY";
    throw e;
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 25000);
  try {
    const r = await fetch(lionBase() + path, {
      method, signal: ctl.signal,
      headers: { "X-Api-Key": key, "X-Api-Secret": secret, "Content-Type": "application/json", Accept: "application/json", "User-Agent": "ApexDashboard/1.0" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error("Lion API " + r.status + ": " + String((data && (data.message || data.error)) || "request failed").slice(0, 200));
    return data;
  } catch (e) {
    if (e.code === "NO_LION_KEY") throw e;
    throw new Error("Lion panel unreachable: " + String(e.message || e).slice(0, 160));
  } finally { clearTimeout(t); }
}

// Pick USA bouquet ids (+ adult when allowed) from whatever shape /bouquets returns.
function pickUsaBouquets(list, adultOk) {
  const arr = Array.isArray(list) ? list : (list && (list.data || list.bouquets || list.items)) || [];
  const ids = [];
  for (const b of arr) {
    const name = String((b && (b.name || b.title || b.bouquet_name)) || "");
    const id = b && (b.id !== undefined ? b.id : b.bouquet_id);
    if (id === undefined || id === null) continue;
    const isAdult = /adult|\+18|xxx/i.test(name);
    if (isAdult && !adultOk) continue;
    if (/\bUSA\b|\bUS\b|UNITED STATES/i.test(name) || (isAdult && adultOk)) ids.push(id);
  }
  return ids;
}

function credsFromLionResponse(d) {
  const objs = [d, d && d.data, d && d.device, d && d.data && d.data.device].filter(Boolean);
  for (const o of objs) {
    if (o.username && o.password) return { username: String(o.username), password: String(o.password), id: o.id || o.device_id || null };
    const url = o.m3u_url || o.url || o.link;
    if (url) {
      try {
        const u = new URL(String(url));
        const un = u.searchParams.get("username"), pw = u.searchParams.get("password");
        if (un && pw) return { username: un, password: pw, id: o.id || null };
      } catch (e) { /* keep looking */ }
    }
  }
  return null;
}

function genUsername() {
  const c = "abcdefghjkmnpqrstuvwxyz23456789";
  let u = "";
  for (let i = 0; i < 10; i++) u += c[Math.floor(Math.random() * c.length)];
  return u;
}

// Packages: GET /packages -> pick id whose credit cost matches duration
// (yearly 1cr, monthly 0.1cr); fall back to name match.
function pickPackage(list, plan) {
  const arr = Array.isArray(list) ? list : (list && (list.data || list.packages || list.items)) || [];
  const wantCr = plan === "monthly" ? 0.1 : (plan === "sixmonth" ? 0.6 : 1);
  const wantName = plan === "monthly" ? /1\s*month/i : (plan === "sixmonth" ? /6\s*month/i : /1\s*year/i);
  for (const pk of arr) {
    const cr = Number(pk && (pk.credits !== undefined ? pk.credits : pk.credit !== undefined ? pk.credit : pk.cost));
    if (Number.isFinite(cr) && Math.abs(cr - wantCr) < 0.001 && pk.id !== undefined) return Number(pk.id);
  }
  for (const pk of arr) {
    if (wantName.test(String((pk && pk.name) || "")) && pk.id !== undefined) return Number(pk.id);
  }
  return null;
}

function pickVods(list, adultOk) {
  const arr = Array.isArray(list) ? list : (list && (list.data || list.vods || list.items)) || [];
  const ids = [];
  for (const b of arr) {
    const name = String((b && (b.name || b.title)) || "");
    const id = b && (b.id !== undefined ? b.id : b.bouquet_id);
    if (id === undefined || id === null) continue;
    if (/adult|\+18|xxx/i.test(name) && !adultOk) continue;
    ids.push(id);
  }
  return ids;
}

async function createLionLine({ name, plan, adultOk }) {
  const pkgs = await lionCall("GET", "/packages");
  const packageId = pickPackage(pkgs, plan);
  if (!packageId) throw new Error("Lion panel: no package found for " + plan);
  let bouquets = [], vods = [];
  try { bouquets = pickUsaBouquets(await lionCall("GET", "/bouquets?type=bouquets"), !!adultOk); } catch (e) { if (e.code === "NO_LION_KEY") throw e; }
  try { vods = pickVods(await lionCall("GET", "/bouquets?type=vods"), !!adultOk); } catch (e) { if (e.code === "NO_LION_KEY") throw e; }
  const username = genUsername();
  const payload = { package: packageId, username, note: name, country: "US" };
  if (bouquets.length) payload.bouquets = bouquets;
  if (vods.length) payload.vods = vods;
  const d = await lionCall("POST", "/devices/m3u", payload);
  const creds = credsFromLionResponse(d);
  if (creds) return creds;
  // Some panels echo only the device; username we generated is authoritative.
  const o = (d && d.data) || d || {};
  if (o.password) return { username, password: String(o.password), id: o.id || null };
  throw new Error("Lion panel returned no credentials (saw: " + JSON.stringify(d).slice(0, 160) + ")");
}

// Live Lion credit balance via GET /me (credit is a string); null if unreadable.
let lionLastError = null;
async function getLionCredits() {
  if (!lionConfigured()) { lionLastError = "not configured"; return null; }
  const errs = [];
  for (const path of ["/me", "/credits", "/dashboard", "/sellers/me", "/balance"]) {
    try {
      const d = await lionCall("GET", path);
      const objs = [d, d && d.data, d && d.data && d.data.user, d && d.user].filter(Boolean);
      for (const o of objs) {
        const v = o.credit !== undefined ? o.credit : (o.credits !== undefined ? o.credits : o.balance);
        if (v !== undefined && v !== null && Number.isFinite(Number(v))) { lionLastError = null; return Number(v); }
      }
      errs.push(path + " no credit: " + JSON.stringify(d).slice(0, 120));
    } catch (e) { errs.push(path + " " + String(e.message || e).slice(0, 100)); }
  }
  lionLastError = errs.join(" | ").slice(0, 500);
  return null;
}

module.exports = { LION_SERVER, lionKey, lionSecret, lionConfigured, lionBase, lionCreditsFor, lionCall, pickUsaBouquets, credsFromLionResponse, createLionLine, getLionCredits, genUsername, pickPackage, pickVods, lionLastError: () => lionLastError };
