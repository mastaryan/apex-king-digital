// Lion panel (StreamHut .live) API client — M.R. TV second provider (2026-12-28).
// Panel API Keys page (Ryan screenshot 2026-12-28): base /api/v1, headers
// X-Api-Key + X-Api-Secret. Both live ONLY in Render env LION_API_KEY/LION_API_SECRET.
// Credit math differs from TVDeluxe: 1 credit = 1 year, 0.1 = 1 month.
"use strict";

const LION_SERVER = "http://line.liondnscloud.ru";
function lionKey() { return process.env.LION_API_KEY || ""; }
function lionSecret() { return process.env.LION_API_SECRET || ""; }
function lionConfigured() { return !!(lionKey() && lionSecret()); }
function lionBase() { return (process.env.LION_API_BASE || "https://lion2.bycdn.network/api/v1").replace(/\/$/, ""); }
function lionCreditsFor(plan, tvs) {
  const per = plan === "monthly" ? 0.1 : 1;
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

async function createLionLine({ name, plan, adultOk }) {
  let bouquets = [];
  try { bouquets = pickUsaBouquets(await lionCall("GET", "/bouquets"), !!adultOk); }
  catch (e) { if (e.code === "NO_LION_KEY") throw e; /* bouquets optional if endpoint shape differs */ }
  const payload = {
    type: "m3u",
    name: name, note: name,
    package: plan === "monthly" ? "1 MONTH" : "1 YEAR",
    duration: plan === "monthly" ? "1_month" : "1_year",
    max_connections: 1,
  };
  if (bouquets.length) payload.bouquets = bouquets;
  const d = await lionCall("POST", "/devices", payload);
  const creds = credsFromLionResponse(d);
  if (!creds) throw new Error("Lion panel returned no credentials (saw: " + JSON.stringify(d).slice(0, 160) + ")");
  return creds;
}

// Live Lion credit balance; null when unconfigured/unreadable (UI says so).
async function getLionCredits() {
  if (!lionConfigured()) return null;
  for (const path of ["/credits", "/dashboard"]) {
    try {
      const d = await lionCall("GET", path);
      const o = (d && d.data) || d || {};
      const v = o.credits !== undefined ? o.credits : (o.balance !== undefined ? o.balance : o.credit_balance);
      if (v !== undefined && v !== null && Number.isFinite(Number(v))) return Number(v);
    } catch (e) { /* try next */ }
  }
  return null;
}

module.exports = { LION_SERVER, lionKey, lionSecret, lionConfigured, lionBase, lionCreditsFor, lionCall, pickUsaBouquets, credsFromLionResponse, createLionLine, getLionCredits };
