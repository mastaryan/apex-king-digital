// GLP Lottery bot (@GLPLotteryBot) — Lucypeptide lottery + Telegram order alerts.
// Runs on the existing apex-dashboard Render service (no new worker).
// Build request: lucypeptide-bot-program-request (site half already live).
//
// Env vars (all set on apex-dashboard):
//   LUCY_TG_BOT_TOKEN, LUCY_DISCORD_BOT_TOKEN, LUCY_WEBHOOK_SECRET
//   LUCY_TG_GROUP_ID, LUCY_TG_STAFF_CHAT_ID
//   LUCY_DISCORD_GUILD_ID, LUCY_DISCORD_ANNOUNCE_CHANNEL_ID
//   LUCY_LILY_DISCORD_USER_ID, LUCY_LILY_TG_USER_ID (may be unset at first)
//   LUCY_DISCORD_APP_ID (optional; defaults to the known GLP Lottery app)
"use strict";

const crypto = require("crypto");
const { BLACKLISTED_USERS, blacklistEntry } = require("./blacklist");

const SITE_BASE = "https://lucypeptide.com";
const TG_ROUTE = "/api/lucy/telegram/webhook";
const ORDERS_ROUTE = "/api/lucy/orders/webhook";
const DISCORD_APP_ID = process.env.LUCY_DISCORD_APP_ID || "1575739084217917542";

const PRIZES = { 1: 10, 2: 10, 3: 15, 4: 15, 5: 20 }; // Beijing Mon..Fri
// Staff exclusion lists (addendum Nov 27): these IDs are filtered out before every pick.
const STAFF_TG_IDS = ["7213362674", "8921727769", "8782959973", "8871958193", "7494640158", "7712164503"]; // Ryan, Lucy, Lily, Cassie, Porgy, Longbeach283
const STAFF_DISCORD_IDS = ["329342011188445184", "1247263344927178804", "1526261440569151629", "1265948792050548758", "343494949506908160", "1112137554884571218"]; // Ryan, Lucy, Lily, Cassie, Porgy, Longbeach283
const TG_COMMANDS = [
  { command: "start", description: "Start the bot" },
  { command: "link", description: "Link your Lucypeptide account" },
  { command: "lottery", description: "Next drawing and prize" },
  { command: "help", description: "List commands" },
];

function env(name) { return process.env[name] || ""; }
function tgToken() { return env("LUCY_TG_BOT_TOKEN"); }
function staffChatId() { return env("LUCY_TG_STAFF_CHAT_ID"); }
function groupId() { return env("LUCY_TG_GROUP_ID"); }
function announceThreadId() {
  const n = Number(env("LUCY_TG_ANNOUNCE_THREAD_ID") || 332);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// ---------- storage (Postgres when available, memory fallback) ----------
let pool = null;
try { pool = require("./pg").getPool(); } catch { pool = null; }
const mem = { links: new Map(), events: new Set(), roster: new Map(), draws: new Set(), strikes: new Map(), liferaft: new Map(), snapshot: [] };

async function dbInit() {
  if (!pool) { console.warn("lucy bot: no DATABASE_URL, using in-memory store"); return; }
  await pool.query(`CREATE TABLE IF NOT EXISTS lucy_links (
    customer_id TEXT PRIMARY KEY, tg_user_id TEXT, discord_user_id TEXT)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS lucy_events (
    event_id TEXT PRIMARY KEY, seen_at TIMESTAMPTZ DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS lucy_roster (
    tg_user_id TEXT PRIMARY KEY, username TEXT, first_name TEXT)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS lucy_draws (
    draw_key TEXT PRIMARY KEY, winner_ref TEXT, drawn_at TIMESTAMPTZ DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS lucy_spam_strikes (
    tg_user_id TEXT PRIMARY KEY, strikes INT NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS lucy_liferaft (
    tg_user_id TEXT PRIMARY KEY, username TEXT, first_name TEXT, registered_at TIMESTAMPTZ DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS lucy_snapshot (
    id SERIAL PRIMARY KEY, kind TEXT, thread_id TEXT, message_id TEXT, text TEXT, seen_at TIMESTAMPTZ DEFAULT now())`);
}

async function linkSave(customerId, platform, userId) {
  if (!pool) {
    const cur = mem.links.get(customerId) || {};
    cur[platform] = userId; mem.links.set(customerId, cur); return;
  }
  const col = platform === "telegram" ? "tg_user_id" : "discord_user_id";
  await pool.query(
    `INSERT INTO lucy_links (customer_id, ${col}) VALUES ($1,$2)
     ON CONFLICT (customer_id) DO UPDATE SET ${col}=$2`, [customerId, userId]);
}

async function linkTgFor(customerId) {
  if (!customerId) return null;
  if (!pool) return mem.links.get(String(customerId))?.telegram || null;
  const r = await pool.query("SELECT tg_user_id FROM lucy_links WHERE customer_id=$1", [String(customerId)]);
  return r.rows[0]?.tg_user_id || null;
}

async function eventSeen(eventId) { // returns true if duplicate
  if (!pool) {
    if (mem.events.has(eventId)) return true;
    mem.events.add(eventId); return false;
  }
  const r = await pool.query(
    "INSERT INTO lucy_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id", [eventId]);
  return r.rowCount === 0;
}

async function rosterAdd(user) {
  if (!user?.id || user.is_bot) return;
  const id = String(user.id);
  if (!pool) { mem.roster.set(id, { id, username: user.username || null, first_name: user.first_name || null }); return; }
  await pool.query(
    `INSERT INTO lucy_roster (tg_user_id, username, first_name) VALUES ($1,$2,$3)
     ON CONFLICT (tg_user_id) DO UPDATE SET username=$2, first_name=$3`,
    [id, user.username || null, user.first_name || null]).catch(() => {});
}

async function rosterRemove(userId) {
  if (!pool) { mem.roster.delete(String(userId)); return; }
  await pool.query("DELETE FROM lucy_roster WHERE tg_user_id=$1", [String(userId)]).catch(() => {});
}

async function rosterList() {
  if (!pool) return [...mem.roster.values()];
  const r = await pool.query("SELECT tg_user_id AS id, username, first_name FROM lucy_roster");
  return r.rows;
}

async function drawClaim(key) { // true = first claim, run the draw
  if (!pool) {
    if (mem.draws.has(key)) return false;
    mem.draws.add(key); return true;
  }
  const r = await pool.query(
    "INSERT INTO lucy_draws (draw_key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING draw_key", [key]);
  return r.rowCount > 0;
}

async function drawRelease(key) {
  if (!pool) { mem.draws.delete(key); return; }
  await pool.query("DELETE FROM lucy_draws WHERE draw_key=$1", [key]);
}

async function drawExists(key) {
  if (!pool) return mem.draws.has(key);
  const r = await pool.query("SELECT 1 FROM lucy_draws WHERE draw_key=$1", [key]);
  return r.rowCount > 0;
}

// ---------- helpers ----------
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || "")), bb = Buffer.from(String(b || ""));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function beijingParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", weekday: "short",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  const wd = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 0 }[p.weekday];
  return { weekday: wd, date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24, minute: Number(p.minute) };
}

function prizeForWeekday(wd) { return PRIZES[wd] || null; }

function pickWinner(list) {
  if (!list?.length) return null;
  return list[crypto.randomInt(list.length)];
}

function csvSet(v) {
  return new Set(String(v || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}

function filterTgRoster(roster, adminIds) {
  const excludedNames = csvSet(env("LUCY_TG_EXCLUDED_USERNAMES") || "masta_ryan");
  const excludedIds = new Set([...STAFF_TG_IDS, ...csvSet(env("LUCY_TG_EXCLUDED_USER_IDS"))]);
  return roster.filter((u) => !adminIds.has(String(u.id)) && !excludedIds.has(String(u.id)) && !excludedNames.has(String(u.username || "").toLowerCase()));
}

async function tgEligibleRoster() {
  const admins = await tg("getChatAdministrators", { chat_id: groupId() });
  const adminIds = new Set(admins.map((a) => String(a.user?.id)).filter(Boolean));
  return filterTgRoster(await rosterList(), adminIds);
}

function isDiscordEligible(member, ownerId) {
  const excludedIds = new Set([...STAFF_DISCORD_IDS, ...csvSet(env("LUCY_DISCORD_EXCLUDED_USER_IDS"))]);
  return !member.user.bot
    && String(member.id) !== String(ownerId || "")
    && !excludedIds.has(String(member.id))
    && !member.permissions?.has?.("Administrator");
}

const SLOT_SYMBOLS = ["🍒", "🍋", "🍇", "🔔", "💎", "7️⃣"];
function slotFrame() {
  return [0, 1, 2].map(() => SLOT_SYMBOLS[crypto.randomInt(SLOT_SYMBOLS.length)]).join(" ");
}

function displayName(u) {
  if (!u) return "member";
  if (u.username) return `@${u.username}`;
  return u.first_name || u.displayName || u.tag || "member";
}

// Pinging mention built from the user ID — works even with no @username.
function tgMention(u) {
  const name = displayName(u).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return u?.id ? `<a href="tg://user?id=${u.id}">${name}</a>` : name;
}

async function siteCall(path, body) {
  const res = await fetch(`${SITE_BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Lucy-Webhook-Secret": env("LUCY_WEBHOOK_SECRET") },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function mintCode(percent, platform, winnerRef) {
  const { status, data } = await siteCall("/api/bot/lottery/code", {
    discount_percent: percent, platform, winner_ref: String(winnerRef),
  });
  if (status !== 200 || !data?.code) throw new Error(`code mint failed: HTTP ${status}`);
  return data.code;
}

// ---------- Telegram ----------
// Read-only methods are safe to retry; sends are not (a lost response could
// mean Telegram already delivered, and a retry would double-post).
const TG_RETRY_METHODS = new Set(["getMe", "getChatAdministrators", "getChatMember"]);
async function tg(method, payload = {}) {
  const attempts = TG_RETRY_METHODS.has(method) ? 4 : 1;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1000 * 2 ** i)); // 2s, 4s, 8s
    try {
      const res = await fetch(`https://api.telegram.org/bot${tgToken()}/${method}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) return data.result;
      lastErr = new Error(`${method} failed: ${data?.description || `HTTP ${res.status}`}`);
      if (res.status !== 429 && res.status < 500) throw lastErr; // real API error, retrying won't help
    } catch (e) {
      if (e === lastErr) throw e;
      lastErr = e; // network blip ("fetch failed") / timeout — retry reads
    }
  }
  throw lastErr;
}

async function tgSend(chatId, text, options = {}) {
  return tg("sendMessage", { chat_id: chatId, text, disable_web_page_preview: true, ...options });
}

// Staff-alert button when the payload carries staff_url:
// order events get "View order", support events get "View ticket".
const ORDER_EVENTS = new Set([
  "order.placed", "order.proof_uploaded", "order.payment_confirmed",
  "order.cancelled", "order.shipped", "order.approval_stale",
]);
const SUPPORT_EVENTS = new Set(["support.ticket_created", "support.ticket_reply"]);
function staffOptions(ev) {
  const label = ORDER_EVENTS.has(ev?.event) ? "View order"
    : SUPPORT_EVENTS.has(ev?.event) ? "View ticket" : null;
  if (!label || !ev?.staff_url) return {};
  try {
    const url = new URL(String(ev.staff_url));
    if (!["http:", "https:"].includes(url.protocol)) return {};
    return { reply_markup: { inline_keyboard: [[{ text: label, url: url.toString() }]] } };
  } catch { return {}; }
}

async function tgStaff(text, options = {}) {
  if (!staffChatId()) return;
  await tgSend(staffChatId(), text, options).catch((e) => console.error("lucy staff send:", e.message));
}

function staffText(ev) {
  if (SUPPORT_EVENTS.has(ev.event)) {
    // Shipping-quote tickets carry a site-composed alert line with the
    // customer, country, and box count — use it as the message body.
    if (ev.quote_needed) {
      if (ev.alert_text) return String(ev.alert_text);
      const ref = ev.request_number || ev.order_number;
      const parts = [`Shipping quote needed${ref ? ` — ${ref}` : ""}`];
      if (ev.customer_name) parts.push(ev.customer_name);
      if (ev.ship_to_country) parts.push(`ship to ${ev.ship_to_country}`);
      if (ev.box_count != null) parts.push(`${ev.box_count} box${ev.box_count === 1 ? "" : "es"}`);
      return `${parts.join(" · ")}. Enter the quote on the payment request in the backend; the customer confirms before paying.`;
    }
    const out = [ev.event === "support.ticket_reply" ? "🎫 Support ticket reply" : "🎫 New support ticket"];
    if (ev.topic) out.push(`Topic: ${ev.topic}`);
    if (ev.subject) out.push(`Subject: ${ev.subject}`);
    if (ev.customer_name) out.push(`Customer: ${ev.customer_name}`);
    if (ev.order_number) out.push(`Order: ${ev.order_number}`);
    return out.join("\n");
  }
  if (ev.event === "order.approval_stale") {
    if (ev.alert_text) return String(ev.alert_text);
    const out = ["💰 Payment submitted — still pending approval"];
    if (ev.order_number) out.push(`Order: ${ev.order_number}`);
    if (ev.total != null) out.push(`Total: $${ev.total} ${ev.currency || "USD"}`);
    if (ev.hours_waiting != null) out.push(`Proof received ${ev.hours_waiting} hour${ev.hours_waiting === 1 ? "" : "s"} ago. Please approve it in the backend.`);
    return out.join("\n");
  }
  const lines = {
    "order.placed": "🧾 New order placed",
    "order.proof_uploaded": "📸 Payment proof uploaded",
    "order.payment_confirmed": "✅ Payment confirmed",
    "order.cancelled": "❌ Order cancelled",
    "order.shipped": "📦 Order shipped",
  };
  const out = [lines[ev.event] || `Order event: ${ev.event}`];
  if (ev.order_number) out.push(`Order: ${ev.order_number}`);
  if (ev.total != null) out.push(`Total: $${ev.total} ${ev.currency || "USD"}`);
  if (ev.tracking_number) out.push(`Tracking: ${ev.tracking_number}`);
  return out.join("\n");
}

function customerText(ev) {
  const n = ev.order_number ? ` ${ev.order_number}` : "";
  if (ev.event === "order.payment_confirmed") return `✅ Payment confirmed for your order${n}. We'll update you when it ships.`;
  if (ev.event === "order.cancelled") return `❌ Your order${n} was cancelled.`;
  if (ev.event === "order.shipped") return `📦 Your order${n} has shipped.${ev.tracking_number ? `\nTracking: ${ev.tracking_number}` : ""}`;
  return null;
}

// Payment-request nudge: private customer DM only — never staff or main group,
// no retries; an undeliverable DM is dropped silently.
function nudgeText(ev) {
  const req = ev.request_number ? ` ${ev.request_number}` : "";
  const total = ev.total != null ? ` ($${ev.total} ${ev.currency || "USD"})` : "";
  const opener = ev.nudge === "second"
    ? `⏰ Still waiting on payment for your request${req}${total}.`
    : `💳 Your payment request${req}${total} is still waiting for payment.`;
  return `${opener}\nYour order is placed as soon as you upload your payment proof.`;
}

function nudgeOptions(ev) {
  try {
    const url = new URL(String(ev.pay_url || ""));
    if (!["http:", "https:"].includes(url.protocol)) return {};
    return { reply_markup: { inline_keyboard: [[{ text: "Pay now", url: url.toString() }]] } };
  } catch { return {}; }
}

async function processOrderEvent(ev) {
  if (ev.event === "cart.abandoned") {
    if (ev.telegram_id) await tgSend(ev.telegram_id, ev.alert_text || "🛒 Your GLP cart is waiting.", ev.cart_url ? {reply_markup:{inline_keyboard:[[{text:"View cart",url:ev.cart_url}]]}} : {}).catch(()=>{});
    return;
  }
  if (ev.event === "payment_request.nudge") {
    if (ev.telegram_id) await tgSend(ev.telegram_id, nudgeText(ev), nudgeOptions(ev)).catch(() => {});
    return;
  }
  await tgStaff(staffText(ev), staffOptions(ev));
  const text = customerText(ev);
  if (!text) return;
  const tgId = await linkTgFor(ev.customer_id);
  if (tgId) await tgSend(tgId, text).catch((e) => console.error("lucy customer DM:", e.message));
}

function nextDrawText() {
  const now = beijingParts();
  const wd = now.weekday;
  const names = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  let add = 0;
  if (wd >= 1 && wd <= 5 && now.hour < 23) add = 0;
  else if (wd === 5) add = 3;
  else if (wd === 6) add = 2;
  else add = 1;
  const nextWd = ((wd + add - 1) % 7) + 1;
  const prize = prizeForWeekday(nextWd === 0 ? 1 : nextWd) || 10;
  return `🎰 Next drawing: ${add === 0 ? "today" : names[(wd + add) % 7]} 11 PM Beijing time\nPrize: ${prize}% OFF\nOne Telegram winner and one Discord winner. Every member is in automatically.`;
}

async function handleLink(platform, userId, code, reply) {
  if (!code) { await reply("Tap Connect Telegram on your Lucypeptide account page, or send /link CODE here in this private chat."); return; }
  const { status, data } = await siteCall("/api/bot/link/verify", {
    code, platform, platform_user_id: String(userId),
  });
  if (status === 200 && data?.customer_id) {
    await linkSave(String(data.customer_id), platform, String(userId));
    await reply("✅ Linked. You'll get your order updates here on Telegram.");
  } else if (status === 409) {
    await reply("That Telegram is already tied to a different account. Please contact support through the website.");
  } else if (status === 400) {
    await reply("That link has expired or was already used. Tap Connect Telegram on your account page again for a fresh one.");
  } else {
    await reply("Linking hit a problem. Try again in a bit.");
  }
}

// ---------- /track ----------
const TRACK_STATUS = {
  unpaid: "waiting for payment",
  pending_verification: "payment proof received — being checked",
  paid: "paid — being prepared",
  processing: "being prepared",
  shipped: "shipped",
  delivered: "delivered",
  cancelled: "cancelled",
};

function escHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function trackingLine(carrier, number, url) {
  const num = escHtml(number);
  let link = null;
  try {
    const u = new URL(String(url || ""));
    if (["http:", "https:"].includes(u.protocol)) link = u.toString();
  } catch { link = null; }
  const lines = [];
  if (carrier) lines.push(`Carrier: ${escHtml(carrier)}`);
  if (link) lines.push(`Track on ${escHtml(carrier || "carrier")}: <a href="${escHtml(link)}">${num}</a>`);
  else lines.push(`Tracking: ${num}`);
  return lines;
}

function trackOrderText(order) {
  const lines = [`📦 ${escHtml(order.number)} — ${TRACK_STATUS[order.status] || escHtml(order.status)}`];
  if (order.tracking_number) lines.push(...trackingLine(order.carrier, order.tracking_number, order.tracking_url));
  const up = order.latest_update;
  if (up) {
    if (up.stage) lines.push(escHtml(up.stage));
    if (up.note) lines.push(escHtml(up.note));
    if (up.local_tracking) lines.push(...trackingLine(up.local_carrier, up.local_tracking, up.local_tracking_url));
  }
  return lines.join("\n");
}

async function handleTrack(userId, reply) {
  const { status, data } = await siteCall("/api/bot/track", { telegram_id: String(userId) });
  if (status !== 200 || !data) { await reply("Tracking hit a problem. Try again in a bit."); return; }
  if (!data.linked) { await reply("Tap Connect Telegram on your Lucypeptide account page, or send /link CODE here in this private chat."); return; }
  if (!data.orders?.length) { await reply(`You have no orders yet.\nShop: ${SITE_BASE}`); return; }
  for (const order of data.orders) await reply(trackOrderText(order));
}

// ---------- Dapeng spam guard (Ryan Dec 24) ----------
// Any mention of @dapengsupplybot in main group: delete post.
// 1st mention: warning post naming them. 2nd: ban. Staff exempt.
const SPAM_MENTION_RE = /@?dapengsupplybot/i;
function mentionsSpam(message) {
  const texts = [message.text, message.caption].filter(Boolean);
  if (texts.some((t) => SPAM_MENTION_RE.test(t))) return true;
  const ents = [...(message.entities || []), ...(message.caption_entities || [])];
  return ents.some((e) => SPAM_MENTION_RE.test(e.url || "") || (e.user && SPAM_MENTION_RE.test(e.user.username || "")));
}
async function strikeAdd(userId) {
  const id = String(userId);
  if (!pool) { const n = (mem.strikes.get(id) || 0) + 1; mem.strikes.set(id, n); return n; }
  const r = await pool.query(
    `INSERT INTO lucy_spam_strikes (tg_user_id, strikes) VALUES ($1,1)
     ON CONFLICT (tg_user_id) DO UPDATE SET strikes=lucy_spam_strikes.strikes+1, updated_at=now()
     RETURNING strikes`, [id]);
  return r.rows[0].strikes;
}
async function spamGuard(message) {
  if (String(message.chat?.id) !== String(groupId())) return false;
  const user = message.from;
  if (!user || user.is_bot || STAFF_TG_IDS.includes(String(user.id))) return false;
  if (!mentionsSpam(message)) return false;
  await tg("deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
  const strikes = await strikeAdd(user.id).catch(() => 1);
  const threadOpts = message.message_thread_id ? { message_thread_id: message.message_thread_id } : {};
  if (strikes >= 2) {
    let banned = false;
    try { await tg("banChatMember", { chat_id: message.chat.id, user_id: user.id, revoke_messages: true }); banned = true; }
    catch (e) { console.error("lucy spam ban:", e.message); }
    await rosterRemove(user.id);
    console.log(`lucy guard ban: rule=dapeng mention strike=${strikes} banned=${banned} user=${user.id}`);
    await tgStaff(`🚫 GLP guard ban\nWho: ${displayName(user)} · ID ${user.id}\nRule: second @dapengsupplybot mention`).catch(() => {});
  } else {
    await tgSend(message.chat.id,
      `⚠️ ${tgMention(user)} — spam warning. That post was deleted.\nNo advertising other shops here. Hit the road with that, or next time you're kicked.`,
      { parse_mode: "HTML", ...threadOpts }).catch((e) => console.error("lucy spam warning:", e.message));
    console.log(`lucy guard warning: rule=dapeng mention strike=1 user=${user.id}`);
  }
  return true;
}


// ---------- Liferaft member recovery (Ryan Dec 30) ----------
async function liferaftAdd(user){ if(!user?.id||user.is_bot) return false; const id=String(user.id);
 if(!pool){ const had=mem.liferaft.has(id); mem.liferaft.set(id,{id,username:user.username||null,first_name:user.first_name||null}); return !had; }
 const r=await pool.query(`INSERT INTO lucy_liferaft (tg_user_id,username,first_name) VALUES ($1,$2,$3) ON CONFLICT (tg_user_id) DO UPDATE SET username=$2,first_name=$3 RETURNING (xmax=0) AS inserted`,[id,user.username||null,user.first_name||null]); return !!r.rows[0]?.inserted; }
async function liferaftList(){ if(!pool) return [...mem.liferaft.values()]; const r=await pool.query("SELECT tg_user_id AS id,username,first_name FROM lucy_liferaft ORDER BY registered_at"); return r.rows; }
async function snapshotAdd(kind,threadId,messageId,text){ const row={kind,thread_id:threadId?String(threadId):null,message_id:messageId?String(messageId):null,text:String(text||"").slice(0,4000)};
 if(!pool){ mem.snapshot.push(row); return; } await pool.query("INSERT INTO lucy_snapshot (kind,thread_id,message_id,text) VALUES ($1,$2,$3,$4)",[row.kind,row.thread_id,row.message_id,row.text]).catch(()=>{}); }
async function snapshotList(){ if(!pool) return mem.snapshot.slice(-50); const r=await pool.query("SELECT kind,thread_id,message_id,text,seen_at FROM lucy_snapshot ORDER BY id DESC LIMIT 50"); return r.rows.reverse(); }
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
async function liferaftBroadcast(url,send=tgSend,delayMs=60){ const list=await liferaftList(); let sent=0,failed=0;
 for(const u of list){ try{ await send(u.id,`🛟 GLP group update\n\nOur Telegram group moved. Join the new group here:\n${url}\n\nSee you there — GLP Team`); sent++; }
  catch(e){ const m=/retry after (\d+)/i.exec(e.message||""); if(m){ await sleep(Number(m[1])*1000); try{ await send(u.id,`🛟 GLP group update\n\nOur Telegram group moved. Join the new group here:\n${url}`); sent++; continue; }catch{} } failed++; }
  if(delayMs) await sleep(delayMs); }
 return {total:list.length,sent,failed}; }
function liferaftSignupText(){ return "🛟 You're on the GLP Life Raft.\n\nIf our Telegram group is ever taken down, this bot will DM you the new invite link here. Nothing else changes."; }

async function handleTgMessage(message) {
  if (!message?.chat?.id) return;
  const inMainGroup = String(message.chat.id) === String(groupId());
  const inStaff = String(message.chat.id) === String(staffChatId());
  if (inMainGroup && message.from) await rosterAdd(message.from);
  if (inMainGroup && message.pinned_message) await snapshotAdd("pin", message.message_thread_id, message.pinned_message.message_id, message.pinned_message.text||message.pinned_message.caption||"");
  if (inMainGroup && message.forum_topic_created) await snapshotAdd("topic", message.message_thread_id, message.message_id, message.forum_topic_created.name);
  if (inMainGroup && message.forum_topic_edited?.name) await snapshotAdd("topic_edit", message.message_thread_id, message.message_id, message.forum_topic_edited.name);
  if (await spamGuard(message)) return;
  if (!message.text) return;

  const parts = message.text.trim().split(/\s+/);
  const command = parts[0].toLowerCase().split("@")[0];
  const reply = (t) => tgSend(message.chat.id, t, message.message_thread_id ? { message_thread_id: message.message_thread_id } : {});

  if (command === "/start") {
    if (message.chat.type === "private" && (parts[1]||"").toLowerCase() === "glp") { await liferaftAdd(message.from); await reply(liferaftSignupText()); return; }
    if (message.chat.type === "private" && parts[1]) { await handleLink("telegram", message.from.id, parts[1], reply); return; }
    await reply("🎰 GLP Lottery\n\nDaily drawings Mon-Fri 11 PM Beijing time. Every member is in automatically.\n\nLink your Lucypeptide account with the Connect Telegram button on your account page to get order updates here.");
    if (message.chat.type === "private" && !env("LUCY_LILY_TG_USER_ID") && message.from) {
      await tgStaff(`Start pressed by ${displayName(message.from)} (ID ${message.from.id}).\nIf this is Lily, set LUCY_LILY_TG_USER_ID=${message.from.id} on apex-dashboard.`);
    }
    return;
  }
  if (command === "/link") {
    if (message.chat.type !== "private") {
      if (parts[1]) await tg("deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
      await reply("Linking happens in a private chat with the bot — tap the bot's name → Start, or use the Connect Telegram button on your account page.");
      return;
    }
    await handleLink("telegram", message.from.id, parts[1], reply);
    return;
  }
  if (command === "/lottery") { await reply(nextDrawText()); return; }
  if (command === "/track") {
    if (message.chat.type !== "private") {
      await reply("Order tracking happens in a private chat with the bot — tap the bot's name → Start, then send /track.");
      return;
    }
    const replyHtml = (t) => tgSend(message.chat.id, t, { parse_mode: "HTML", ...(message.message_thread_id ? { message_thread_id: message.message_thread_id } : {}) });
    await handleTrack(message.from.id, replyHtml);
    return;
  }
  if (command === "/help" || command === "/commands") {
    await reply("Commands:\n/start — start the bot\n/link CODE — link your Lucypeptide account\n/track — where your order is\n/lottery — next drawing and prize\n/help — this list");
    return;
  }
  if (command === "/liferaft") { if(message.chat.type!=="private"){ await reply("Tap the bot's name → Start to join the Life Raft."); return; } await liferaftAdd(message.from); await reply(liferaftSignupText()); return; }
  if (command === "/liferaftcount" && inStaff) { const l=await liferaftList(); await reply(`🛟 Life Raft registered: ${l.length}`); return; }
  if (command === "/liferaftsend" && inStaff) { const url=parts[1]; if(!/^https:\/\/t\.me\//.test(url||"")){ await reply("Use: /liferaftsend https://t.me/+INVITE"); return; } await reply("Sending…"); const r=await liferaftBroadcast(url); await reply(`🛟 Life Raft send done: ${r.sent}/${r.total} sent, ${r.failed} failed.`); return; }
  if (command === "/snapshot" && inStaff) { const rows=await snapshotList(); await reply(rows.length?rows.map(r=>`${r.kind} thread=${r.thread_id||"-"} msg=${r.message_id||"-"} ${String(r.text||"").slice(0,120)}`).join("\n"):"No pins/topics recorded yet."); return; }
  if (command === "/drawtest" && inStaff) { await drawTest(reply); return; }
  if (command === "/drawrun" && inStaff) { // rerun today's skipped Telegram draw
    const now = beijingParts();
    if (!prizeForWeekday(now.weekday)) { await reply("🎰 No draw scheduled today (Beijing weekday)."); return; }
    await drawRelease(`draw-${now.date}-telegram`);
    await reply("🎰 Rerunning today's Telegram draw…");
    await runDraws();
    return;
  }
  if (command === "/repostproof" && inStaff) {
    const [, order, total, url] = parts;
    const ev = { event: "order.proof_uploaded", order_number: order, total, staff_url: url };
    if (!order || !total || !staffOptions(ev).reply_markup) { await reply("Use: /repostproof ORDER TOTAL STAFF_URL"); return; }
    await tgStaff(staffText(ev), staffOptions(ev));
    return;
  }
  if (command === "/repoststale" && inStaff) {
    const [, order, total, hours, url] = parts;
    const ev = { event: "order.approval_stale", order_number: order, total, hours_waiting: Number(hours), staff_url: url };
    if (!order || !total || !hours || !staffOptions(ev).reply_markup) { await reply("Use: /repoststale ORDER TOTAL HOURS STAFF_URL"); return; }
    await tgStaff(staffText(ev), staffOptions(ev));
    return;
  }
}

// Join blacklist (db/blacklist.js, shared with QWB): listed joiner is
// banned at once, messages revoked, logged to staff, no roster add.
// Staff IDs are never banned. Global Net itself is not accessible;
// BadBot in the group is the route to that list.
async function blacklistBan(user) {
  const entry = blacklistEntry(user);
  if (!entry || user?.is_bot || STAFF_TG_IDS.includes(String(user.id))) return false;
  let banned = false;
  try {
    await tg("banChatMember", { chat_id: groupId(), user_id: user.id, revoke_messages: true });
    banned = true;
  } catch (e) { console.error("lucy blacklist ban:", e.message); }
  const who = [user.first_name, user.last_name].filter(Boolean).join(" ") || "(no name)";
  const handle = user.username ? `@${user.username}` : "(no username)";
  console.log(`lucy guard ban: rule=blacklist join check banned=${banned} user=${user.id} username=${user.username || "-"}`);
  await tgStaff([
    banned ? "🚫 GLP guard ban" : "⚠️ GLP guard ban FAILED",
    `Who: ${who} (${handle}) · ID ${user.id}`,
    "Rule: blacklist join check",
    `Message: (no message — join check) ${entry.reason}`,
  ].join("\n")).catch((e) => console.error("lucy guard ban log:", e.message));
  await rosterRemove(user.id);
  return true;
}

// Startup sweep: ban listed accounts already sitting in the group.
async function enforceBlacklist() {
  if (!groupId()) return;
  for (const entry of BLACKLISTED_USERS) {
    try {
      const m = await tg("getChatMember", { chat_id: groupId(), user_id: entry.id });
      if (["member", "restricted"].includes(m?.status)) {
        await blacklistBan(m.user || { id: entry.id, username: entry.username });
      } else {
        console.log(`lucy blacklist: @${entry.username} (${entry.id}) status=${m?.status}, not in GLP group`);
      }
    } catch (e) {
      console.log(`lucy blacklist: @${entry.username} (${entry.id}) not reachable in GLP group: ${e.message}`);
    }
  }
}

async function handleChatMember(cm) {
  const user = cm?.new_chat_member?.user;
  if (!user || String(cm.chat?.id) !== String(groupId())) return;
  const status = cm.new_chat_member.status;
  const wasIn = ["member", "administrator", "creator"].includes(cm.old_chat_member?.status);
  if (!wasIn && ["member", "restricted"].includes(status) && await blacklistBan(user)) return;
  if (["member", "administrator", "creator"].includes(status)) await rosterAdd(user);
  if (["left", "kicked"].includes(status)) await rosterRemove(user.id);
}

// ---------- lottery ----------
async function tgShow(winner, prize) {
  const threadId = announceThreadId();
  const threadOpts = threadId ? { message_thread_id: threadId } : {};
  const msg = await tgSend(groupId(), "🎰 Today's GLP Lottery drawing is starting…", threadOpts);
  for (const n of [3, 2, 1]) {
    await new Promise((r) => setTimeout(r, 1500));
    await tg("editMessageText", { chat_id: groupId(), message_id: msg.message_id, text: `🎰 Drawing… ${n}` }).catch(() => {});
  }
  await tg("sendDice", { chat_id: groupId(), emoji: "🎰", ...threadOpts }).catch(() => {});
  await new Promise((r) => setTimeout(r, 2500));
  await tg("editMessageText", {
    chat_id: groupId(), message_id: msg.message_id,
    text: `🎉 Congrats ${tgMention(winner)}, Lily will be reaching out to you\nPrize: ${prize}% OFF your next order`,
    parse_mode: "HTML",
  });
}

function lilyText(platform, winnerName, prize, code) {
  return `🎉 New lottery winner!\nPlatform: ${platform}\nWinner: ${winnerName}\nPrize: ${prize}% OFF\nTheir code: ${code}\n\nPlease message the winner and give them the code. It works one time only and expires in 90 days.`;
}

async function dmLilyTelegram(text) {
  const id = env("LUCY_LILY_TG_USER_ID");
  if (!id) { await tgStaff(`⚠️ Lily's Telegram ID is not set yet, so her winner DM could not be sent.\n\n${text}`); return; }
  await tgSend(id, text).catch((e) => console.error("lucy Lily TG DM:", e.message));
}

async function runTelegramDraw(prize, dryRun = false) {
  let roster;
  try {
    roster = await tgEligibleRoster();
  } catch (e) {
    await tgStaff(`🎰 Telegram draw skipped: could not verify admins (${e.message}).`);
    return null;
  }
  const winner = pickWinner(roster);
  if (!winner) { await tgStaff("🎰 Telegram draw skipped: no eligible members so far."); return null; }
  if (dryRun) return winner;
  await tgShow(winner, prize);
  const code = await mintCode(prize, "telegram", winner.id);
  await dmLilyTelegram(lilyText("Telegram", displayName(winner), prize, code));
  return winner;
}

// ---------- Discord ----------
let discordClient = null;

async function discordRoster() {
  const guild = await discordClient.guilds.fetch(env("LUCY_DISCORD_GUILD_ID"));
  const members = await guild.members.fetch();
  return [...members.values()].filter((m) => isDiscordEligible(m, guild.ownerId))
    .map((m) => ({ id: m.id, username: m.user.username, displayName: m.displayName, tag: m.user.tag }));
}

async function runDiscordDraw(prize, dryRun = false) {
  if (!discordClient?.isReady()) { await tgStaff("🎰 Discord draw skipped: Discord bot is not connected."); return null; }
  const winner = pickWinner(await discordRoster());
  if (!winner) { await tgStaff("🎰 Discord draw skipped: no eligible members found."); return null; }
  if (dryRun) return winner;
  const channel = await discordClient.channels.fetch(env("LUCY_DISCORD_ANNOUNCE_CHANNEL_ID"));
  const msg = await channel.send("🎰 Today's GLP Lottery drawing is starting…");
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 650));
    await msg.edit(`🎰 ${slotFrame()}`).catch(() => {});
  }
  await msg.edit("🎰 7️⃣ 7️⃣ 7️⃣").catch(() => {});
  await new Promise((r) => setTimeout(r, 800));
  await msg.edit(`🎉 Congrats <@${winner.id}>, Lily will be reaching out to you\nPrize: ${prize}% OFF your next order`);
  const code = await mintCode(prize, "discord", winner.id);
  const text = lilyText("Discord", `@${winner.username}`, prize, code);
  const lily = await discordClient.users.fetch(env("LUCY_LILY_DISCORD_USER_ID")).catch(() => null);
  if (lily) await lily.send(text).catch((e) => console.error("lucy Lily Discord DM:", e.message));
  await dmLilyTelegram(text);
  return winner;
}

async function drawTest(reply) {
  const prize = prizeForWeekday(beijingParts().weekday) || 10;
  const tgWinner = await runTelegramDraw(prize, true).catch((e) => { console.error(e); return null; });
  const dcWinner = await runDiscordDraw(prize, true).catch((e) => { console.error(e); return null; });
  await reply(`🧪 Draw dry-run (no codes minted, nothing posted publicly)\nTelegram pick: ${tgWinner ? displayName(tgWinner) : "none"}\nDiscord pick: ${dcWinner ? "@" + dcWinner.username : "none"}\nPrize would be: ${prize}% OFF`);
}

// Per-platform claims: a skipped/failed Telegram draw can rerun later in the
// 23:00 Beijing hour without duplicating the Discord draw (and vice versa).
// Legacy single claim (draw-YYYY-MM-DD, pre-Dec 31) means Discord already ran
// that day but Telegram may have been skipped — mark Discord done, let
// Telegram catch up.
async function runDraws() {
  const now = beijingParts();
  const prize = prizeForWeekday(now.weekday);
  if (!prize) return;
  if (await drawExists(`draw-${now.date}`)) await drawClaim(`draw-${now.date}-discord`);
  if (await drawClaim(`draw-${now.date}-telegram`)) {
    console.log(`lucy bot: running Telegram draw for ${now.date} (${prize}%)`);
    await runTelegramDraw(prize).catch((e) => { console.error("lucy TG draw:", e.message); tgStaff(`⚠️ Telegram draw failed: ${e.message}`); });
  }
  if (await drawClaim(`draw-${now.date}-discord`)) {
    console.log(`lucy bot: running Discord draw for ${now.date} (${prize}%)`);
    await runDiscordDraw(prize).catch((e) => { console.error("lucy Discord draw:", e.message); tgStaff(`⚠️ Discord draw failed: ${e.message}`); });
  }
}

function startScheduler() {
  setInterval(async () => {
    const now = beijingParts();
    // Whole 23:00 hour, not just :00 — claims make repeats no-ops, and a
    // deploy/restart inside the hour still catches a missed draw.
    if (now.hour === 23) await runDraws().catch((e) => console.error("lucy scheduler:", e.message));
  }, 30000);
}

async function initDiscord() {
  const token = env("LUCY_DISCORD_BOT_TOKEN");
  if (!token) { console.log("lucy bot: Discord token missing, Discord side inert"); return; }
  const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder } = require("discord.js");
  discordClient = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.DirectMessages] });

  const commands = [
    new SlashCommandBuilder().setName("link").setDescription("Link your Lucypeptide account")
      .addStringOption((o) => o.setName("code").setDescription("Your link code").setRequired(true)),
    new SlashCommandBuilder().setName("lottery").setDescription("Next drawing and prize"),
  ].map((c) => c.toJSON());
  const rest = new REST({ version: "10" }).setToken(token);
  await rest.put(Routes.applicationGuildCommands(DISCORD_APP_ID, env("LUCY_DISCORD_GUILD_ID")), { body: commands })
    .catch((e) => console.error("lucy discord commands:", e.message));

  discordClient.on("interactionCreate", async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    if (interaction.commandName === "lottery") { await interaction.reply(nextDrawText()); return; }
    if (interaction.commandName === "link") {
      await interaction.deferReply({ ephemeral: true });
      await handleLink("discord", interaction.user.id, interaction.options.getString("code"),
        (t) => interaction.editReply(t));
    }
  });
  await discordClient.login(token);
  console.log(`lucy bot: Discord online as ${discordClient.user.tag}`);
}

// ---------- mount ----------
function webhookUrl() {
  const base = process.env.RENDER_EXTERNAL_URL || "https://apex-dashboard-c0fq.onrender.com";
  return `${base.replace(/\/$/, "")}${TG_ROUTE}`;
}

async function initTelegram() {
  if (!tgToken()) { console.log("lucy bot: TG token missing, Telegram side inert"); return; }
  const me = await tg("getMe");
  console.log(`lucy bot: Telegram online as @${me.username}`);
  await tg("setMyCommands", { commands: TG_COMMANDS }).catch(() => {});
  const payload = { url: webhookUrl(), allowed_updates: ["message", "chat_member"] };
  const secret = env("LUCY_WEBHOOK_SECRET");
  if (/^[A-Za-z0-9_-]{1,256}$/.test(secret)) payload.secret_token = secret;
  await tg("setWebhook", payload);
  console.log(`lucy bot: Telegram webhook set: ${payload.url}`);
}

function mountLucyBot(app) {
  app.post(ORDERS_ROUTE, async (req, res) => {
    if (!timingSafeEqualStr(req.get("X-Lucy-Webhook-Secret"), env("LUCY_WEBHOOK_SECRET"))) {
      return res.sendStatus(401);
    }
    const ev = req.body || {};
    if (!ev.event || !ev.event_id) return res.sendStatus(400);
    res.sendStatus(200);
    try {
      if (await eventSeen(ev.event_id)) return;
      await processOrderEvent(ev);
    } catch (e) { console.error("lucy order event:", e.message); }
  });

  app.post(TG_ROUTE, async (req, res) => {
    const secret = env("LUCY_WEBHOOK_SECRET");
    if (/^[A-Za-z0-9_-]{1,256}$/.test(secret) &&
        req.get("X-Telegram-Bot-Api-Secret-Token") !== secret) return res.sendStatus(403);
    res.sendStatus(200);
    try {
      const update = req.body || {};
      if (update.message) await handleTgMessage(update.message);
      if (update.chat_member) await handleChatMember(update.chat_member);
    } catch (e) { console.error("lucy TG update:", e.message); }
  });

  dbInit()
    .then(() => initTelegram())
    .then(() => enforceBlacklist())
    .then(() => initDiscord())
    .then(() => startScheduler())
    .catch((e) => console.error("lucy bot init:", e.message));
  return true;
}

module.exports = {
  mountLucyBot, beijingParts, prizeForWeekday, pickWinner, timingSafeEqualStr,
  staffText, staffOptions, customerText, nudgeText, nudgeOptions, trackOrderText, nextDrawText, filterTgRoster, isDiscordEligible, slotFrame, tgMention, TG_ROUTE, ORDERS_ROUTE,
  handleChatMember, blacklistBan, enforceBlacklist, mentionsSpam, spamGuard, liferaftAdd, liferaftList, liferaftBroadcast, liferaftSignupText, snapshotAdd, snapshotList, handleTgMessage, tg,
};
