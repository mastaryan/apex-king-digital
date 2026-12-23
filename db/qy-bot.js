// QY Peptides bot (@QYPeptidesBot) — order/support alerts, COA posts,
// /track, welcome, link guard, FAQ.
// Runs on the existing apex-dashboard Render service with the GLP, QWB,
// Mister TV and HKL ranking bots — each brand keeps its own bot/token,
// all in one service, no extra $7/mo worker.
//
// Env vars (set on apex-dashboard; token entered by Ryan, never in chat):
//   QY_TG_BOT_TOKEN      BotFather token for @QYPeptidesBot
//   QY_WEBHOOK_SECRET    shared secret: site event header + Telegram
//                        secret_token + site /api/bot/* calls
//   QY_SITE_BASE_URL     default https://qypeptides.com
//   QY_WELCOME           "on" = bot posts its own welcome behind Rose
//                        (default off: first try is editing Rose's text)
//   QY_CUSTOMER_ALERTS   "off" disables paid/shipped customer DMs
//   QY_LINK_WHITELIST    comma list of user ids / @usernames that may
//                        post links in the customer group
"use strict";

const crypto = require("crypto");
const PRICE_LIST = require("./qy-price-list");

const TG_ROUTE = "/api/qy/telegram/webhook";
const EVENTS_ROUTE = "/api/qy/events/webhook";

// Route by ID, not name (captured Dec 9, 2026).
const CUSTOMER_CHAT_ID = "-1005978096782"; // QY Biotechnology
const ADMIN_CHAT_ID = "-1006080664795"; // QY Admin (private)
const TOPICS = {
  welcome: 1, chat: 3, shipping: 5, invitation: 7,
  testReport: 9, announcements: 11, ordering: 13,
};
const ADMIN_TOPICS = { general: 1, adminChat: 2, orderAlerts: 3, supportAlerts: 4 };

const TG_COMMANDS = [
  { command: "start", description: "Start the bot" },
  { command: "link", description: "Link your QY Peptides account" },
  { command: "track", description: "Track your order" },
  { command: "help", description: "List commands" },
];

function env(name) { return process.env[name] || ""; }
function tgToken() { return env("QY_TG_BOT_TOKEN"); }
function siteBase() { return (env("QY_SITE_BASE_URL") || "https://qypeptides.com").replace(/\/$/, ""); }
function welcomeOn() { return env("QY_WELCOME").toLowerCase() === "on"; }
function customerAlertsOn() { return env("QY_CUSTOMER_ALERTS").toLowerCase() !== "off"; }
function linkWhitelist() {
  return new Set(env("QY_LINK_WHITELIST").split(",").map((s) => s.trim().replace(/^@/, "").toLowerCase()).filter(Boolean));
}

// Topic 1 is the General topic: Telegram rejects message_thread_id 1
// ("message thread not found", learned on QWB Dec 8). Omit it there.
function threadOpt(topicId) {
  return topicId && Number(topicId) !== 1 ? { message_thread_id: Number(topicId) } : {};
}

// ---------- storage (Postgres when available, memory fallback) ----------
let pool = null;
try { pool = require("./pg").getPool(); } catch { pool = null; }
const mem = {
  links: new Map(), events: new Set(), welcomes: new Map(),
  welcomePosts: new Map(), strikes: new Map(), joined: new Map(), setup: new Set(),
};

async function dbInit() {
  if (!pool) { console.warn("qy bot: no DATABASE_URL, using in-memory store"); return; }
  await pool.query(`CREATE TABLE IF NOT EXISTS qy_links (
    customer_id TEXT PRIMARY KEY, tg_user_id TEXT)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS qy_events (
    event_id TEXT PRIMARY KEY, seen_at TIMESTAMPTZ DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS qy_welcomes (
    user_id TEXT PRIMARY KEY, welcomed_at TIMESTAMPTZ DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS qy_welcome_posts (
    chat_id TEXT, message_id BIGINT, delete_at TIMESTAMPTZ,
    PRIMARY KEY (chat_id, message_id))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS qy_strikes (
    user_id TEXT PRIMARY KEY, username TEXT, strikes INT DEFAULT 0,
    updated_at TIMESTAMPTZ DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS qy_members (
    user_id TEXT PRIMARY KEY, joined_at TIMESTAMPTZ DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS qy_setup (
    key TEXT PRIMARY KEY, done_at TIMESTAMPTZ DEFAULT now())`);
}

async function linkSave(customerId, userId) {
  if (!pool) { mem.links.set(String(customerId), String(userId)); return; }
  await pool.query(
    `INSERT INTO qy_links (customer_id, tg_user_id) VALUES ($1,$2)
     ON CONFLICT (customer_id) DO UPDATE SET tg_user_id=$2`, [String(customerId), String(userId)]);
}

async function linkTgFor(customerId) {
  if (!customerId) return null;
  if (!pool) return mem.links.get(String(customerId)) || null;
  const r = await pool.query("SELECT tg_user_id FROM qy_links WHERE customer_id=$1", [String(customerId)]);
  return r.rows[0]?.tg_user_id || null;
}

async function eventSeen(eventId) { // true = duplicate, already handled
  if (!pool) {
    if (mem.events.has(eventId)) return true;
    mem.events.add(eventId); return false;
  }
  const r = await pool.query(
    "INSERT INTO qy_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id", [eventId]);
  return r.rowCount === 0;
}

async function memberJoined(userId) {
  if (!pool) { mem.joined.set(String(userId), Date.now()); return; }
  await pool.query(
    `INSERT INTO qy_members (user_id, joined_at) VALUES ($1, now())
     ON CONFLICT (user_id) DO UPDATE SET joined_at = now()`, [String(userId)]).catch(() => {});
}

async function memberJoinedAt(userId) {
  if (!pool) return mem.joined.get(String(userId)) || null;
  const r = await pool.query("SELECT joined_at FROM qy_members WHERE user_id=$1", [String(userId)]);
  return r.rows[0] ? new Date(r.rows[0].joined_at).getTime() : null;
}

// ---------- helpers ----------
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || "")), bb = Buffer.from(String(b || ""));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function httpUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : "";
  } catch { return ""; }
}

function escapeHtml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function siteCall(path, body) {
  const res = await fetch(`${siteBase()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Qy-Webhook-Secret": env("QY_WEBHOOK_SECRET") },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

// ---------- Telegram ----------
async function tg(method, payload = {}) {
  const res = await fetch(`https://api.telegram.org/bot${tgToken()}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) throw new Error(`${method} failed: ${data?.description || `HTTP ${res.status}`}`);
  return data.result;
}

async function tgSend(chatId, text, options = {}) {
  return tg("sendMessage", { chat_id: chatId, text, disable_web_page_preview: true, ...options });
}

async function isChatAdmin(chatId, userId) {
  if (!userId) return false;
  try {
    const m = await tg("getChatMember", { chat_id: chatId, user_id: userId });
    return ["administrator", "creator"].includes(m?.status);
  } catch { return false; }
}

// ---------- site events -> topics ----------
// Order events -> QY Admin / Order Alerts. Support -> Support Alerts.
// COA added -> customer group / Test Report. Nothing payment-related
// (wallet addresses, handles, payment links) and no customer personal
// info ever goes in a group or alert: order number, items, total and
// payment method name only.
const ORDER_EVENTS = new Set([
  "order.placed", "order.proof_uploaded", "order.paid",
  "order.payment_confirmed", "order.shipped", "order.cancelled",
]);
const SUPPORT_EVENTS = new Set([
  "support.ticket_created", "support.customer_reply", "support.ticket_reply",
]);
const COA_EVENTS = new Set(["coa.added", "coa.uploaded"]);
const PAID_EVENTS = new Set(["order.paid", "order.payment_confirmed"]);

function itemsText(ev) {
  const items = Array.isArray(ev.items) ? ev.items : [];
  const lines = items.map((it) => {
    if (typeof it === "string") return it;
    const qty = it?.quantity ?? it?.qty;
    const name = it?.name || it?.product || it?.title || it?.code || "";
    return name ? `${qty ? `${qty} × ` : ""}${name}` : "";
  }).filter(Boolean);
  return lines.length ? lines.join(", ") : "";
}

function staffText(ev) {
  if (SUPPORT_EVENTS.has(ev.event)) {
    const out = [ev.event === "support.ticket_created" ? "🎫 New support ticket" : "🎫 Support ticket reply"];
    if (ev.ticket_id != null) out.push(`Ticket: #${ev.ticket_id}`);
    if (ev.subject) out.push(`Subject: ${ev.subject}`);
    if (ev.order_number) out.push(`Order: ${ev.order_number}`);
    return out.join("\n");
  }
  const titles = {
    "order.placed": "🧾 New order placed",
    "order.proof_uploaded": "📸 Payment proof uploaded — waiting to be checked",
    "order.paid": "✅ Order paid",
    "order.payment_confirmed": "✅ Order paid",
    "order.shipped": "📦 Order shipped",
    "order.cancelled": "❌ Order cancelled",
  };
  const out = [titles[ev.event] || `Order event: ${ev.event}`];
  if (ev.order_number) out.push(`Order: ${ev.order_number}`);
  const items = itemsText(ev);
  if (items) out.push(`Items: ${items}`);
  if (ev.total != null) out.push(`Total: $${ev.total} ${ev.currency || "USD"}`);
  if (ev.payment_method) out.push(`Payment method: ${ev.payment_method}`);
  return out.join("\n");
}

function staffOptions(ev) {
  const label = ORDER_EVENTS.has(ev?.event) ? "View order"
    : SUPPORT_EVENTS.has(ev?.event) ? "View ticket" : null;
  const url = label ? httpUrl(ev?.staff_url) : "";
  return url ? { reply_markup: { inline_keyboard: [[{ text: label, url }]] } } : {};
}

function coaText(ev) {
  const out = ["🧪 New COA added"];
  if (ev.product) out.push(`Product: ${ev.product}`);
  if (ev.lot) out.push(`Lot: ${ev.lot}`);
  return out.join("\n");
}

function coaOptions(ev) {
  const url = httpUrl(ev?.coa_url) || httpUrl(ev?.url);
  return url ? { reply_markup: { inline_keyboard: [[{ text: "View COA", url }]] } } : {};
}

function customerText(ev) {
  const n = ev.order_number ? ` ${ev.order_number}` : "";
  if (PAID_EVENTS.has(ev.event)) return `✅ Payment confirmed for your order${n}. We'll update you when it ships.`;
  if (ev.event === "order.shipped") return `📦 Your order${n} has shipped. Send /track any time to check its status.`;
  return null;
}

async function processEvent(ev) {
  if (COA_EVENTS.has(ev.event)) {
    await tgSend(CUSTOMER_CHAT_ID, coaText(ev),
      { ...threadOpt(TOPICS.testReport), ...coaOptions(ev) })
      .catch((e) => console.error("qy coa post:", e.message));
    return;
  }
  if (SUPPORT_EVENTS.has(ev.event)) {
    await tgSend(ADMIN_CHAT_ID, staffText(ev),
      { ...threadOpt(ADMIN_TOPICS.supportAlerts), ...staffOptions(ev) })
      .catch((e) => console.error("qy support alert:", e.message));
    return;
  }
  if (!ORDER_EVENTS.has(ev.event)) return;
  await tgSend(ADMIN_CHAT_ID, staffText(ev),
    { ...threadOpt(ADMIN_TOPICS.orderAlerts), ...staffOptions(ev) })
    .catch((e) => console.error("qy order alert:", e.message));
  if (!customerAlertsOn()) return;
  const text = customerText(ev);
  if (!text) return;
  const tgId = ev.telegram_id || ev.tg_user_id || await linkTgFor(ev.customer_id);
  if (tgId) await tgSend(tgId, text).catch((e) => console.error("qy customer DM:", e.message));
}

// ---------- link + track (DM only) ----------
async function handleLink(userId, code, reply) {
  if (!code) { await reply("Send it like this: /link CODE — get your code from your qypeptides.com account page."); return; }
  let status, data;
  try {
    ({ status, data } = await siteCall("/api/bot/link/verify", {
      code, platform: "telegram", platform_user_id: String(userId),
    }));
  } catch { await reply("Linking hit a problem. Try again in a bit."); return; }
  if (status === 200 && data?.customer_id) {
    await linkSave(String(data.customer_id), String(userId));
    await reply("✅ Linked. You'll get your order updates here, and /track shows your order status.");
  } else if (status === 409) {
    await reply("That account is already linked to a different Telegram account.");
  } else if (status === 400) {
    await reply("That code is wrong, expired, or already used. Get a fresh code from your account page and try again.");
  } else {
    await reply("Linking hit a problem. Try again in a bit.");
  }
}

function plainStatus(order) {
  const s = String(order?.status || "").toLowerCase();
  const words = {
    unpaid: "waiting for payment", pending_verification: "payment proof being checked",
    paid: "paid — being packed", shipped: "shipped", delivered: "delivered",
    cancelled: "cancelled", canceled: "cancelled",
  };
  return words[s] || (s ? s.replace(/_/g, " ") : "status unavailable");
}

async function handleTrack(userId, reply) {
  let status, data;
  try {
    ({ status, data } = await siteCall("/api/bot/track", { telegram_id: String(userId) }));
  } catch { status = 0; }
  if (status === 200 && Array.isArray(data?.orders)) {
    if (!data.orders.length) { await reply("You have no orders yet. Order at qypeptides.com."); return; }
    for (const order of data.orders.slice(0, 5)) {
      // Status only — no addresses, no payment details, no tracking numbers.
      await reply(`📦 Order ${order.order_number || ""}\nStatus: ${plainStatus(order)}`.trim());
    }
    return;
  }
  if (status === 404 || data?.error === "not_linked") {
    await reply("Link your account first: get a code from your qypeptides.com account page, then send /link CODE here.");
    return;
  }
  await reply("Tracking hit a problem. Try again in a bit, or check your order on qypeptides.com.");
}

// ---------- welcome (behind Rose, only when QY_WELCOME=on) ----------
const WELCOME_DEDUPE_MS = 24 * 60 * 60 * 1000;
const WELCOME_DELETE_MS = 12 * 60 * 60 * 1000;
const WELCOME_KEYBOARD = { inline_keyboard: [
  [{ text: "🛒 Shop Kits", url: "https://qypeptides.com/?utm_source=telegram&utm_medium=welcome" }],
  [
    { text: "🧪 COAs", url: "https://qypeptides.com/coas?utm_source=telegram&utm_medium=welcome" },
    { text: "📦 Track Order", url: "https://qypeptides.com/track?utm_source=telegram&utm_medium=welcome" },
  ],
] };

function welcomeText(user) {
  const name = user?.username
    ? `@${escapeHtml(user.username)}`
    : `<a href="tg://user?id=${user?.id}">${escapeHtml(user?.first_name || "there")}</a>`;
  return `👋 Welcome to QY Biotechnology, ${name}!\n\nOrder at qypeptides.com — see Ordering Methods and Price List for how it works, and Chat to talk.`;
}

async function claimWelcome(userId) {
  if (!pool) {
    const now = Date.now();
    const last = mem.welcomes.get(String(userId));
    if (last && now - last < WELCOME_DEDUPE_MS) return null;
    mem.welcomes.set(String(userId), now);
    return now;
  }
  const r = await pool.query(
    `INSERT INTO qy_welcomes (user_id, welcomed_at) VALUES ($1, now())
     ON CONFLICT (user_id) DO UPDATE SET welcomed_at = now()
     WHERE qy_welcomes.welcomed_at <= now() - interval '24 hours'
     RETURNING welcomed_at`, [String(userId)]);
  return r.rows[0]?.welcomed_at || null;
}

async function releaseWelcome(userId, stamp) {
  if (!stamp) return;
  if (!pool) {
    if (mem.welcomes.get(String(userId)) === stamp) mem.welcomes.delete(String(userId));
    return;
  }
  await pool.query("DELETE FROM qy_welcomes WHERE user_id=$1 AND welcomed_at=$2",
    [String(userId), stamp]).catch(() => {});
}

function scheduleWelcomeDelete(chatId, messageId, delayMs) {
  const timer = setTimeout(async () => {
    try { await tg("deleteMessage", { chat_id: chatId, message_id: messageId }); }
    catch (e) {
      if (!/not found|can't be deleted|message to delete/i.test(e.message)) {
        scheduleWelcomeDelete(chatId, messageId, 10 * 60 * 1000);
        return;
      }
    }
    mem.welcomePosts.delete(`${chatId}:${messageId}`);
    if (pool) await pool.query("DELETE FROM qy_welcome_posts WHERE chat_id=$1 AND message_id=$2",
      [String(chatId), messageId]).catch(() => {});
  }, Math.max(0, delayMs));
  timer.unref?.();
}

async function rememberWelcomePost(chatId, messageId) {
  mem.welcomePosts.set(`${chatId}:${messageId}`, Date.now() + WELCOME_DELETE_MS);
  if (pool) {
    await pool.query(
      `INSERT INTO qy_welcome_posts (chat_id, message_id, delete_at)
       VALUES ($1,$2, now() + interval '12 hours')
       ON CONFLICT (chat_id, message_id) DO NOTHING`,
      [String(chatId), messageId]).catch((e) => console.error("qy welcome post save:", e.message));
  }
  scheduleWelcomeDelete(chatId, messageId, WELCOME_DELETE_MS);
}

async function restoreWelcomePosts() {
  if (!pool) return;
  const r = await pool.query("SELECT chat_id, message_id, delete_at FROM qy_welcome_posts");
  for (const row of r.rows) {
    scheduleWelcomeDelete(row.chat_id, Number(row.message_id),
      new Date(row.delete_at).getTime() - Date.now());
  }
}

async function welcomeUser(user) {
  if (!user?.id || user.is_bot) return false;
  await memberJoined(user.id);
  if (!welcomeOn()) return false;
  const stamp = await claimWelcome(user.id);
  if (!stamp) return false;
  try {
    const sent = await tgSend(CUSTOMER_CHAT_ID, welcomeText(user), {
      parse_mode: "HTML", reply_markup: WELCOME_KEYBOARD, ...threadOpt(TOPICS.welcome),
    });
    if (sent?.message_id) await rememberWelcomePost(CUSTOMER_CHAT_ID, sent.message_id);
    return true;
  } catch (e) {
    console.error("qy welcome send:", e.message);
    await releaseWelcome(user.id, stamp);
    return false;
  }
}

function joinedStatus(member) {
  if (!member) return false;
  if (member.status === "restricted") return member.is_member !== false;
  return ["member", "administrator", "creator"].includes(member.status);
}

async function handleChatMember(cm) {
  if (String(cm?.chat?.id) !== CUSTOMER_CHAT_ID) return;
  if (joinedStatus(cm.old_chat_member) || !joinedStatus(cm.new_chat_member)) return;
  await welcomeUser(cm.new_chat_member.user);
}

async function handleNewChatMembers(message) {
  if (String(message?.chat?.id) !== CUSTOMER_CHAT_ID) return;
  for (const user of message.new_chat_members || []) await welcomeUser(user);
}

// ---------- link guard + media/flood (customer group only) ----------
// Non-admin link = delete + strike; strike 3 = permanent ban; admins
// DM'd on every strike; strikes persist; /unban clears. Whitelisted
// vendors and qypeptides.com links are allowed. New members (<24h)
// can't post media (silent delete). Flood >5 msgs/10s = 60s mute.
const LINK_RE = /(?:https?:\/\/|www\.)[^\s<>()]+|\b(?:t\.me|wa\.me|discord\.gg)\/[^\s<>()]+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|gg|me|co|site|shop|store|xyz|top|info|biz|online|link|app|dev|tv|cc|ru|cn|uk|au|us|eu|one|live|pro|vip|club|fun|icu|buzz|work|life|world|today|agency|digital|media|network|systems|technology|solutions|services|group|company|business|global|international|center|support|help|zone|city|land|house|farm|market|deals|sale|sales|express|delivery|shipping|download|files|drive|cloud|host|hosting|server|website|blog|news|video|stream|watch|game|casino|bet|poker|win|free|offer|promo|discount|coupon|deal|buy|sell|wholesale|supplier|vendor|telegram|discord|whatsapp|facebook|instagram|twitter|tiktok|youtube|google|amazon|paypal|crypto|wallet|bank|finance|money|health|medical|pharma|peptide|peptides|steroid|sarms|research|labs|lab|biotech|pharmacy|drug|medicine|supplement|protein|fitness|gym|diet|travel|hotel|flight|ticket|booking|rent|car|home|estate|property|school|education|job|jobs|career|law|legal|gov|ai)(?:\/[^\s<>()]*)?/gi;

function hostOf(candidate) {
  const cleaned = String(candidate || "").replace(/[.,;:!?)\]]+$/, "");
  try {
    const url = new URL(/^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`);
    return url.hostname.toLowerCase();
  } catch { return ""; }
}

function linkHosts(message) {
  const strings = [];
  if (message.text) strings.push(message.text);
  if (message.caption) strings.push(message.caption);
  for (const [text, entities] of [[message.text, message.entities], [message.caption, message.caption_entities]]) {
    for (const e of entities || []) {
      if (e.url) strings.push(e.url);
      else if (e.type === "url" && text) strings.push(text.slice(e.offset, e.offset + e.length));
    }
  }
  const hosts = [];
  for (const s of strings) {
    for (const m of String(s).matchAll(LINK_RE)) {
      const h = hostOf(m[0]);
      if (h) hosts.push(h);
    }
  }
  return hosts;
}

function hasBadLink(message) {
  return linkHosts(message).some((h) => !(h === "qypeptides.com" || h.endsWith(".qypeptides.com")));
}

async function addStrike(user) {
  if (!pool) {
    const n = (mem.strikes.get(String(user.id)) || 0) + 1;
    mem.strikes.set(String(user.id), n);
    return n;
  }
  const r = await pool.query(
    `INSERT INTO qy_strikes (user_id, username, strikes) VALUES ($1,$2,1)
     ON CONFLICT (user_id) DO UPDATE SET strikes = qy_strikes.strikes + 1,
       username = $2, updated_at = now()
     RETURNING strikes`, [String(user.id), user.username || null]);
  return r.rows[0]?.strikes || 1;
}

async function clearStrikes(userId) {
  if (!pool) { mem.strikes.delete(String(userId)); return; }
  await pool.query("DELETE FROM qy_strikes WHERE user_id=$1", [String(userId)]).catch(() => {});
}

async function strikeUserIdFor(username) {
  const name = String(username || "").replace(/^@/, "").toLowerCase();
  if (!name || !pool) return null;
  const r = await pool.query(
    "SELECT user_id FROM qy_strikes WHERE lower(username)=$1", [name]);
  return r.rows[0]?.user_id || null;
}

async function dmAdmins(text) {
  try {
    const admins = await tg("getChatAdministrators", { chat_id: CUSTOMER_CHAT_ID });
    for (const a of admins || []) {
      if (a.user?.is_bot) continue;
      await tgSend(a.user.id, text).catch(() => {}); // needs their Start tap
    }
  } catch (e) { console.error("qy admin DM:", e.message); }
  // The private admin room always gets it too, Start tap or not.
  await tgSend(ADMIN_CHAT_ID, text, threadOpt(ADMIN_TOPICS.adminChat)).catch(() => {});
}

const flood = new Map(); // userId -> [timestamps]
function isFlooding(userId) {
  const now = Date.now();
  const hits = (flood.get(String(userId)) || []).filter((t) => now - t < 10000);
  hits.push(now);
  flood.set(String(userId), hits);
  return hits.length > 5;
}

const MEDIA_KEYS = ["photo", "video", "document", "animation", "sticker", "voice", "video_note", "audio"];
function hasMedia(message) { return MEDIA_KEYS.some((k) => message[k]); }

// Returns true when the message was handled by the guard.
async function guardMessage(message) {
  if (String(message.chat.id) !== CUSTOMER_CHAT_ID) return false;
  if (message.sender_chat || message.from?.is_bot || !message.from?.id) return false;
  const user = message.from;
  const whitelisted = linkWhitelist().has(String(user.id)) ||
    (user.username && linkWhitelist().has(user.username.toLowerCase()));
  if (whitelisted) return false;
  if (await isChatAdmin(message.chat.id, user.id)) return false;

  if (hasBadLink(message)) {
    await tg("deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
    const strikes = await addStrike(user);
    const who = user.username ? `@${user.username}` : `${user.first_name || "member"} (${user.id})`;
    if (strikes >= 3) {
      await tg("banChatMember", { chat_id: message.chat.id, user_id: user.id })
        .catch((e) => console.error("qy strike ban:", e.message));
      await dmAdmins(`🚫 QY link guard: ${who} hit strike 3 and is permanently banned. /unban clears it.`);
    } else {
      await dmAdmins(`⚠️ QY link guard: link from ${who} deleted — strike ${strikes} of 3.`);
    }
    return true;
  }

  if (hasMedia(message)) {
    const joinedAt = await memberJoinedAt(user.id);
    if (joinedAt && Date.now() - joinedAt < 24 * 60 * 60 * 1000) {
      await tg("deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
      return true;
    }
  }

  if (isFlooding(user.id)) {
    await tg("restrictChatMember", {
      chat_id: message.chat.id, user_id: user.id,
      permissions: { can_send_messages: false },
      until_date: Math.floor(Date.now() / 1000) + 60,
    }).catch((e) => console.error("qy flood mute:", e.message));
    return true;
  }
  return false;
}

async function handleUnban(message, arg, reply) {
  if (!(await isChatAdmin(message.chat.id, message.from?.id)) &&
      String(message.chat.id) !== ADMIN_CHAT_ID) {
    await reply("Admins only.");
    return;
  }
  let targetId = message.reply_to_message?.from?.id || null;
  if (!targetId && arg) {
    targetId = /^\d+$/.test(arg) ? arg : await strikeUserIdFor(arg);
  }
  if (!targetId) { await reply("Reply to their message with /unban, or send /unban @username (only works if they have a strike on file) or /unban USER_ID."); return; }
  await tg("unbanChatMember", { chat_id: CUSTOMER_CHAT_ID, user_id: targetId, only_if_banned: true })
    .catch((e) => console.error("qy unban:", e.message));
  await clearStrikes(targetId);
  await reply(`✅ Unbanned ${targetId} and cleared their strikes.`);
}

// ---------- FAQ (Chat topic only) ----------
const FAQ = [
  { re: /\b(how (do i|to) order|ordering|place an order|buy)\b/i,
    text: "Order at qypeptides.com — pick your kits, check out, and follow the payment steps on your order page. The Ordering Methods and Price List topic has the full rundown." },
  { re: /\b(pay|payment|alibaba|paypal|crypto|usdt|bank|card)\b/i,
    text: "Payment options show at checkout on qypeptides.com. Crypto details appear on your own order page after you place the order; other methods open a private support ticket with instructions. Never pay anyone who DMs you payment details." },
  { re: /\b(ship|shipping|delivery|how long|arrive)\b/i,
    text: "Once your order ships you get a DM from this bot. Send /track to the bot in a private chat to check status — order details are never posted in the group." },
  { re: /\b(track|tracking|where.*order|order status)\b/i,
    text: "Message @QYPeptidesBot privately and send /track. Link your qypeptides.com account first with the code from your account page (/link CODE)." },
  { re: /\b(coa|test report|lab report|certificate)\b/i,
    text: "COAs are posted in the Test Report topic here and on qypeptides.com." },
  { re: /\b(price|prices|cost|how much)\b/i,
    text: "Kit prices are in the Ordering Methods and Price List topic and on qypeptides.com." },
  { re: /\b(dosage|dose|how (much|to) (take|use|inject)|protocol|cycle)\b/i,
    text: "We can't give dosage or usage guidance. Products are for research use only." },
];

const faqCooldown = new Map();
async function faqMessage(message) {
  if (String(message.chat.id) !== CUSTOMER_CHAT_ID) return false;
  if (Number(message.message_thread_id) !== TOPICS.chat) return false;
  if (!message.text || message.from?.is_bot) return false;
  const hit = FAQ.find((f) => f.re.test(message.text));
  if (!hit) return false;
  const key = `${message.from.id}:${hit.text.slice(0, 24)}`;
  if (Date.now() - (faqCooldown.get(key) || 0) < 60000) return true;
  faqCooldown.set(key, Date.now());
  await tgSend(message.chat.id, hit.text, threadOpt(TOPICS.chat)).catch(() => {});
  return true;
}

// ---------- one-time topic setup (/setup, admin room) ----------
const ORDERING_TEXT = [
  "🛒 How ordering works",
  "",
  "1. Order at qypeptides.com and pick a payment method at checkout.",
  "2. Paying crypto? The payment details appear on your own order page after you place the order.",
  "3. Paying another way (Alibaba / PayPal / bank / card)? A private support ticket opens with your payment instructions.",
  "4. Your order is confirmed once payment is verified, then it's packed and shipped.",
  "",
  "Payment details only ever appear on your own order page or private ticket — never in this group, and never from someone DMing you.",
].join("\n");

const ANNOUNCEMENT_TEXT = [
  "📣 QY Biotechnology — qypeptides.com is live",
  "",
  "Order kits on the website. Link your account to @QYPeptidesBot (code on your account page, then /link CODE in a private chat) to get order updates and use /track.",
  "",
  "COAs land in Test Report. Prices are in Ordering Methods and Price List.",
].join("\n");

const SHIPPING_TEXT = [
  "📦 Shipping status",
  "",
  "Once your order ships, @QYPeptidesBot DMs you. Send /track to the bot in a private chat any time to check your order status.",
  "",
  "Everything stays private — no order details, addresses, or tracking numbers are ever posted in this group.",
].join("\n");

function priceChunks() {
  const lines = PRICE_LIST.map((p) => `${p.code} — ${p.name} ${p.spec} — $${p.price}`);
  const chunks = [];
  let cur = "💲 QY Peptides price list (kits)\nShipment within 12 hours. Goods photographed before delivery.\n";
  for (const line of lines) {
    if (cur.length + line.length + 1 > 3800) { chunks.push(cur.trim()); cur = ""; }
    cur += `\n${line}`;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

async function setupDone(key) {
  if (!pool) return mem.setup.has(key);
  const r = await pool.query("SELECT key FROM qy_setup WHERE key=$1", [key]);
  return r.rowCount > 0;
}

async function setupMark(key) {
  if (!pool) { mem.setup.add(key); return; }
  await pool.query("INSERT INTO qy_setup (key) VALUES ($1) ON CONFLICT DO NOTHING", [key]).catch(() => {});
}

async function postAndPin(chatId, topicId, text) {
  const sent = await tgSend(chatId, text, threadOpt(topicId));
  if (sent?.message_id) {
    await tg("pinChatMessage", { chat_id: chatId, message_id: sent.message_id, disable_notification: true })
      .catch((e) => console.error("qy pin:", e.message));
  }
  return sent;
}

// Posts + pins the topic starter content once. /setup force reposts.
// Existing 2 COAs are not posted here — the site refires coa.added for
// them, or Felix supplies product/lot/link, so nothing is invented.
async function runSetup(force) {
  const done = [];
  if (force || !(await setupDone("ordering"))) {
    await postAndPin(CUSTOMER_CHAT_ID, TOPICS.ordering, ORDERING_TEXT);
    for (const chunk of priceChunks()) {
      await tgSend(CUSTOMER_CHAT_ID, chunk, threadOpt(TOPICS.ordering));
    }
    await setupMark("ordering");
    done.push("Ordering Methods + price list");
  }
  if (force || !(await setupDone("announcements"))) {
    await postAndPin(CUSTOMER_CHAT_ID, TOPICS.announcements, ANNOUNCEMENT_TEXT);
    await setupMark("announcements");
    done.push("Announcements intro");
  }
  if (force || !(await setupDone("shipping"))) {
    await postAndPin(CUSTOMER_CHAT_ID, TOPICS.shipping, SHIPPING_TEXT);
    await setupMark("shipping");
    done.push("Shipping Status info");
  }
  return done;
}

// ---------- message handling ----------
const HELP_TEXT = [
  "Commands:",
  "/start — start the bot",
  "/link CODE — link your qypeptides.com account (private chat)",
  "/track — your order status (private chat)",
  "/help — this list",
  "Admins: /unban, /setup",
].join("\n");

async function handleTgMessage(message) {
  if (!message?.chat?.id) return;
  if (message.new_chat_members?.length) { await handleNewChatMembers(message); return; }
  const isPrivate = message.chat.type === "private";
  if (!isPrivate && (await guardMessage(message))) return;
  if (!message.text) return;
  const parts = message.text.trim().split(/\s+/).filter(Boolean);
  const command = (parts[0] || "").toLowerCase().split("@")[0];
  const reply = (t) => tgSend(message.chat.id, t,
    message.message_thread_id ? threadOpt(message.message_thread_id) : {});

  const hasStartPayload = command === "/start" && Boolean(parts[1]);
  if (!isPrivate && (command === "/link" || hasStartPayload)) {
    await tg("deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
    await reply("Link your account in a private chat with me — tap my name and press Start.");
    return;
  }
  if (command === "/start") {
    if (parts[1]) { await handleLink(message.from.id, parts[1], reply); return; }
    await reply("👋 QY Peptides bot\n\nLink your qypeptides.com account with /link CODE to get order updates and use /track.");
    return;
  }
  if (command === "/link") { await handleLink(message.from.id, parts[1], reply); return; }
  if (command === "/track") {
    if (isPrivate) await handleTrack(message.from.id, reply);
    else {
      if (!(await isChatAdmin(message.chat.id, message.from?.id))) {
        await tg("deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
      }
      await reply("Tracking is private — message @QYPeptidesBot directly and send /track there.");
    }
    return;
  }
  if (command === "/help" || command === "/commands" || command === "!commands") {
    await reply(HELP_TEXT);
    return;
  }
  if (command === "/unban") { await handleUnban(message, parts[1], reply); return; }
  if (command === "/setup") {
    if (String(message.chat.id) !== ADMIN_CHAT_ID) { await reply("Run /setup in the QY Admin room."); return; }
    try {
      const done = await runSetup(parts[1] === "force");
      await reply(done.length
        ? `✅ Posted + pinned: ${done.join(", ")}.\nStill open: the 2 existing COAs for Test Report (site refires coa.added, or send product/lot/link).`
        : "Already set up. /setup force reposts everything.");
    } catch (e) {
      await reply(`Setup hit a problem: ${e.message}. Is the bot admin in QY Biotechnology with pin rights?`);
    }
    return;
  }
  if (!isPrivate) await faqMessage(message);
}

async function handleMyChatMember(cm) {
  const chat = cm?.chat;
  if (!chat?.id || chat.type === "private") return;
  const status = cm.new_chat_member?.status;
  if (!["member", "administrator", "creator"].includes(status)) return;
  console.log(`qy bot: in chat ${chat.id} as ${status}`);
  if (String(chat.id) === ADMIN_CHAT_ID) {
    await tgSend(ADMIN_CHAT_ID,
      "👋 QY Peptides bot is in. Run /setup here once I'm admin in QY Biotechnology (delete, ban, restrict, pin).",
      threadOpt(ADMIN_TOPICS.adminChat)).catch(() => {});
  }
}

// ---------- mount ----------
function webhookUrl() {
  const base = process.env.RENDER_EXTERNAL_URL || "https://apex-dashboard-c0fq.onrender.com";
  return `${base.replace(/\/$/, "")}${TG_ROUTE}`;
}

async function initTelegram() {
  if (!tgToken()) { console.log("qy bot: TG token missing, Telegram side inert"); return; }
  const me = await tg("getMe");
  console.log(`qy bot: Telegram online as @${me.username}`);
  await tg("setMyCommands", { commands: TG_COMMANDS }).catch(() => {});
  const payload = { url: webhookUrl(), allowed_updates: ["message", "my_chat_member", "chat_member"] };
  const secret = env("QY_WEBHOOK_SECRET");
  if (/^[A-Za-z0-9_-]{1,256}$/.test(secret)) payload.secret_token = secret;
  await tg("setWebhook", payload);
  console.log(`qy bot: Telegram webhook set: ${payload.url}`);
}

// QY_BOT_PAUSED=1 (Ryan 2026-12-23, QY store suspended): ack-and-drop
// webhook updates, skip Telegram setup entirely. Token stays in env;
// resume = unset/flip the flag + redeploy. Other bots unaffected.
function qyPaused() { return env("QY_BOT_PAUSED") === "1"; }

function mountQYBot(app) {
  if (qyPaused()) {
    app.post(EVENTS_ROUTE, (req, res) => res.sendStatus(200));
    app.post(TG_ROUTE, (req, res) => res.sendStatus(200));
    console.log("qy bot: PAUSED via QY_BOT_PAUSED (webhooks acked and dropped)");
    return false;
  }
  app.post(EVENTS_ROUTE, async (req, res) => {
    if (!timingSafeEqualStr(req.get("X-Qy-Webhook-Secret"), env("QY_WEBHOOK_SECRET"))) {
      return res.sendStatus(401);
    }
    const ev = req.body || {};
    if (!ev.event || !ev.event_id) return res.sendStatus(400);
    res.sendStatus(200);
    try {
      if (await eventSeen(ev.event_id)) return;
      await processEvent(ev);
    } catch (e) { console.error("qy site event:", e.message); }
  });

  app.post(TG_ROUTE, async (req, res) => {
    const secret = env("QY_WEBHOOK_SECRET");
    if (/^[A-Za-z0-9_-]{1,256}$/.test(secret) &&
        req.get("X-Telegram-Bot-Api-Secret-Token") !== secret) return res.sendStatus(403);
    res.sendStatus(200);
    try {
      const update = req.body || {};
      if (update.message) await handleTgMessage(update.message);
      if (update.my_chat_member) await handleMyChatMember(update.my_chat_member);
      if (update.chat_member) await handleChatMember(update.chat_member);
    } catch (e) { console.error("qy TG update:", e.message); }
  });

  dbInit()
    .then(() => restoreWelcomePosts())
    .then(() => initTelegram())
    .catch((e) => console.error("qy bot init:", e.message));
  return true;
}

module.exports = {
  mountQYBot, qyPaused, TG_ROUTE, EVENTS_ROUTE, CUSTOMER_CHAT_ID, ADMIN_CHAT_ID,
  TOPICS, ADMIN_TOPICS, TG_COMMANDS, HELP_TEXT, ORDERING_TEXT,
  ANNOUNCEMENT_TEXT, SHIPPING_TEXT, staffText, staffOptions, coaText,
  coaOptions, customerText, plainStatus, itemsText, hasBadLink, linkHosts,
  welcomeText, WELCOME_KEYBOARD, priceChunks, FAQ, threadOpt, siteBase,
  handleTgMessage, processEvent, runSetup,
};
