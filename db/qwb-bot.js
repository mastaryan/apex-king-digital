// QWB Orders bot — Telegram order alerts only (no lottery).
// Runs on the existing apex-dashboard Render service (no new worker).
//
// Env vars (all set on apex-dashboard):
//   QWB_TG_BOT_TOKEN, QWB_WEBHOOK_SECRET, QWB_SITE_BASE_URL
//   QWB_TG_STAFF_CHAT_ID (the one staff alerts group, all warehouses)
//   QWB_CUSTOMER_ALERTS ("on" enables customer DMs; default off = staff only)
"use strict";

const crypto = require("crypto");

const TG_ROUTE = "/api/qwb/telegram/webhook";
const ORDERS_ROUTE = "/api/qwb/orders/webhook";

const TG_COMMANDS = [
  { command: "start", description: "Start the bot" },
  { command: "link", description: "Link your QWB account" },
  { command: "track", description: "Track your order" },
  { command: "help", description: "List commands" },
];

const TRACK_DM_TEXT = "Track your order here: https://qwbiotech.com/track — enter your order number and the email address on the order.";
const TRACK_GROUP_POINTER = "Tracking is private — message the bot directly and send /track there, or use qwbiotech.com/track";

function env(name) { return process.env[name] || ""; }
function tgToken() { return env("QWB_TG_BOT_TOKEN"); }
function siteBase() { return env("QWB_SITE_BASE_URL").replace(/\/$/, ""); }
function customerAlertsOn() { return env("QWB_CUSTOMER_ALERTS").toLowerCase() === "on"; }

// One staff group for all warehouses.
function staffChatFor() {
  return env("QWB_TG_STAFF_CHAT_ID");
}

// Country flag beside each order: warehouse field first, then the
// country code in the order number (AU / UK / CN tokens or prefixes).
const FLAGS = { AU: "🇦🇺", UK: "🇬🇧", CN: "🇨🇳" };
function countryKey(value) {
  const v = String(value || "").trim().toUpperCase();
  return { AU: "AU", AUS: "AU", AUSTRALIA: "AU", UK: "UK", GB: "UK", GBR: "UK", CN: "CN", CHN: "CN", CHINA: "CN" }[v] || null;
}
function countryFor(ev) {
  let key = countryKey(ev?.warehouse);
  if (!key && ev?.order_number) {
    const tokens = String(ev.order_number).toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
    for (const t of tokens) {
      key = countryKey(t) || countryKey(t.replace(/\d.*$/, ""));
      if (key) break;
    }
  }
  return key;
}
function flagFor(ev) {
  const key = countryFor(ev);
  return key ? FLAGS[key] : "";
}

// ---------- storage (Postgres when available, memory fallback) ----------
let pool = null;
try { pool = require("./pg").getPool(); } catch { pool = null; }
const mem = { links: new Map(), events: new Set() };

async function dbInit() {
  if (!pool) { console.warn("qwb bot: no DATABASE_URL, using in-memory store"); return; }
  await pool.query(`CREATE TABLE IF NOT EXISTS qwb_links (
    customer_id TEXT PRIMARY KEY, tg_user_id TEXT)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS qwb_events (
    event_id TEXT PRIMARY KEY, seen_at TIMESTAMPTZ DEFAULT now())`);
}

async function linkSave(customerId, userId) {
  if (!pool) { mem.links.set(String(customerId), String(userId)); return; }
  await pool.query(
    `INSERT INTO qwb_links (customer_id, tg_user_id) VALUES ($1,$2)
     ON CONFLICT (customer_id) DO UPDATE SET tg_user_id=$2`, [String(customerId), String(userId)]);
}

async function linkTgFor(customerId) {
  if (!customerId) return null;
  if (!pool) return mem.links.get(String(customerId)) || null;
  const r = await pool.query("SELECT tg_user_id FROM qwb_links WHERE customer_id=$1", [String(customerId)]);
  return r.rows[0]?.tg_user_id || null;
}

async function eventSeen(eventId) { // returns true if duplicate
  if (!pool) {
    if (mem.events.has(eventId)) return true;
    mem.events.add(eventId); return false;
  }
  const r = await pool.query(
    "INSERT INTO qwb_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id", [eventId]);
  return r.rowCount === 0;
}

// ---------- helpers ----------
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || "")), bb = Buffer.from(String(b || ""));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

async function siteCall(path, body) {
  if (!siteBase()) throw new Error("QWB_SITE_BASE_URL is not set");
  const res = await fetch(`${siteBase()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Qwb-Webhook-Secret": env("QWB_WEBHOOK_SECRET") },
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

// Staff-alert button when the payload carries staff_url:
// order events get "View order", support events get "View ticket".
const ORDER_EVENTS = new Set([
  "order.placed", "order.proof_uploaded", "order.payment_confirmed",
  "order.shipped", "order.cancelled", "order.delivery_problem",
]);
const SUPPORT_EVENTS = new Set(["support.ticket_created", "support.ticket_reply"]);
function httpUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : "";
  } catch { return ""; }
}

function staffOptions(ev) {
  const label = ORDER_EVENTS.has(ev?.event) ? "View order"
    : SUPPORT_EVENTS.has(ev?.event) ? "View ticket" : null;
  const url = label ? httpUrl(ev?.staff_url) : "";
  if (!url) return {};
  return { reply_markup: { inline_keyboard: [[{ text: label, url }]] } };
}

async function tgStaff(ev, text) {
  const chatId = staffChatFor(ev);
  if (!chatId) return;
  await tgSend(chatId, text, staffOptions(ev)).catch((e) => console.error("qwb staff send:", e.message));
}

function staffText(ev) {
  if (SUPPORT_EVENTS.has(ev.event)) {
    const out = [ev.event === "support.ticket_reply" ? "🎫 Support ticket reply" : "🎫 New support ticket"];
    if (ev.topic) out.push(`Topic: ${ev.topic}`);
    if (ev.subject) out.push(`Subject: ${ev.subject}`);
    if (ev.customer_name) out.push(`Customer: ${ev.customer_name}`);
    if (ev.order_number) out.push(`Order: ${ev.order_number}`);
    return out.join("\n");
  }
  const lines = {
    "order.placed": "🧾 New order placed",
    "order.proof_uploaded": "📸 Payment proof uploaded — waiting to be checked",
    "order.payment_confirmed": "✅ Payment confirmed / order marked paid",
    "order.shipped": "📦 Order shipped",
    "order.cancelled": "❌ Order cancelled",
    "order.delivery_problem": "⚠️ Delivery problem",
    "coa.uploaded": "🧪 COA uploaded — waiting for review",
    "inventory.low_stock": "📉 Low stock warning",
  };
  const flag = flagFor(ev);
  const out = [lines[ev.event] || `Order event: ${ev.event}`];
  if (ev.order_number) out.push(`Order: ${flag ? flag + " " : ""}${ev.order_number}`);
  else if (flag) out.push(`Warehouse: ${flag} ${ev.warehouse}`);
  else if (ev.warehouse) out.push(`Warehouse: ${ev.warehouse}`);
  if (ev.total != null) out.push(`Total: $${ev.total} ${ev.currency || "USD"}`);
  if (ev.tracking_number) out.push(`Tracking: ${ev.tracking_number}`);
  if (ev.product) out.push(`Product: ${ev.product}`);
  if (ev.stock != null) out.push(`Stock left: ${ev.stock}`);
  if (ev.note) out.push(String(ev.note));
  return out.join("\n");
}

function customerText(ev) {
  const n = ev.order_number ? ` ${ev.order_number}` : "";
  if (ev.event === "order.payment_confirmed") return `✅ Payment confirmed for your order${n}. We'll update you when it ships.`;
  if (ev.event === "order.cancelled") return `❌ Your order${n} was cancelled.`;
  if (ev.event === "order.shipped") return `📦 Your order${n} has shipped.${ev.tracking_number ? `\nTracking: ${ev.tracking_number}` : ""}`;
  return null;
}

// Payment-request nudge: private DM to the linked customer only — no staff
// post. Stage 1 = 30 min untouched, stage 2 = 2 hours. No valid pay link,
// no DM.
function nudgeText(ev) {
  const url = httpUrl(ev?.pay_url);
  if (!url) return null;
  if (Number(ev?.stage) === 1) return `Your QWB payment request is waiting — finish your payment here: ${url}`;
  if (Number(ev?.stage) === 2) return `Still waiting on your payment — your request will expire if the proof isn't uploaded: ${url}`;
  return null;
}

async function nudgeTgFor(ev) {
  const direct = ev?.telegram_id || ev?.tg_user_id || ev?.platform_user_id;
  if (direct) return String(direct);
  return linkTgFor(ev?.customer_id);
}

async function processOrderEvent(ev) {
  if (ev.event === "payment_request.nudge") {
    if (!customerAlertsOn()) return;
    const text = nudgeText(ev);
    if (!text) return;
    const tgId = await nudgeTgFor(ev);
    if (tgId) await tgSend(tgId, text).catch((e) => console.error("qwb nudge DM:", e.message));
    return;
  }
  await tgStaff(ev, staffText(ev));
  if (!customerAlertsOn()) return;
  const text = customerText(ev);
  if (!text) return;
  const tgId = await linkTgFor(ev.customer_id);
  if (tgId) await tgSend(tgId, text).catch((e) => console.error("qwb customer DM:", e.message));
}

async function handleLink(userId, code, reply) {
  if (!code) { await reply("Send it like this: /link CODE — get your code from your QWB account page."); return; }
  const { status, data } = await siteCall("/api/bot/link/verify", {
    code, platform: "telegram", platform_user_id: String(userId),
  });
  if (status === 200 && data?.customer_id) {
    await linkSave(String(data.customer_id), String(userId));
    await reply("✅ Linked. You'll get your order updates here on Telegram.");
  } else if (status === 409) {
    await reply("That account is already linked to a different QWB account.");
  } else if (status === 400) {
    await reply("That code is wrong, expired, or already used. Get a fresh code from your account page and try again.");
  } else {
    await reply("Linking hit a problem. Try again in a bit.");
  }
}

async function isChatAdmin(chatId, userId) {
  try {
    const m = await tg("getChatMember", { chat_id: chatId, user_id: userId });
    return ["administrator", "creator"].includes(m?.status);
  } catch { return false; }
}

// /track in a group: delete the attempt (admins exempt), post one pointer in
// the same topic, then delete the pointer after 30 seconds. No order detail
// ever goes in a group.
async function handleGroupTrack(message) {
  if (!(await isChatAdmin(message.chat.id, message.from?.id))) {
    await tg("deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
  }
  const sent = await tgSend(message.chat.id, TRACK_GROUP_POINTER,
    message.message_thread_id ? { message_thread_id: message.message_thread_id } : {}).catch(() => null);
  if (sent?.message_id) {
    const timer = setTimeout(() => {
      tg("deleteMessage", { chat_id: message.chat.id, message_id: sent.message_id }).catch(() => {});
    }, 30000);
    timer.unref?.();
  }
}

// Link moderation: pdfhost.io = delete + ban + public notice; any other
// non-allowlisted link = silent delete. Admins and bots are exempt;
// qwbiotech.com links are always allowed.
const PDFHOST_NOTICE = "🚫 Caught one: pdfhost spam deleted and the poster is banned — @QWBOrdersBot on duty. 发广告的？慢走不送 👋\nThe only website allowed in here is qwbiotech.com — place your order there today.";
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

function linkTier(message) {
  const hosts = linkHosts(message);
  if (hosts.some((h) => h === "pdfhost.io" || h.endsWith(".pdfhost.io"))) return 1;
  if (hosts.some((h) => !(h === "qwbiotech.com" || h.endsWith(".qwbiotech.com")))) return 2;
  return 0;
}

async function moderateGroupMessage(message) {
  if (message.chat.type === "private" || message.sender_chat || message.from?.is_bot) return false;
  const tier = linkTier(message);
  if (!tier) return false;
  if (await isChatAdmin(message.chat.id, message.from?.id)) return false;
  await tg("deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
  if (tier === 1 && message.from?.id) {
    let banned = false;
    try {
      await tg("banChatMember", { chat_id: message.chat.id, user_id: message.from.id });
      banned = true;
    } catch (e) { console.error("qwb pdfhost ban:", e.message); }
    if (banned) {
      await tgSend(message.chat.id, PDFHOST_NOTICE,
        message.message_thread_id ? { message_thread_id: message.message_thread_id } : {}).catch(() => {});
    }
  }
  return true;
}

async function handleTgMessage(message) {
  if (!message?.chat?.id || (!message.text && !message.caption)) return;
  const parts = (message.text || "").trim().split(/\s+/).filter(Boolean);
  const command = (parts[0] || "").toLowerCase().split("@")[0];
  const reply = (t) => tgSend(message.chat.id, t, message.message_thread_id ? { message_thread_id: message.message_thread_id } : {});

  const isPrivate = message.chat.type === "private";
  if (!isPrivate && (await moderateGroupMessage(message))) return;
  const hasStartPayload = command === "/start" && Boolean(parts[1]);
  if (!isPrivate && (command === "/link" || hasStartPayload)) {
    await tg("deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
    await reply("Link your account in a private chat with me — tap my name and press Start.");
    return;
  }
  if (command === "/start") {
    if (parts[1]) { await handleLink(message.from.id, parts[1], reply); return; }
    await reply("📦 QWB Orders\n\nLink your QWB account with /link CODE to get your order updates here.");
    return;
  }
  if (command === "/link") { await handleLink(message.from.id, parts[1], reply); return; }
  if (command === "/track") {
    if (isPrivate) await reply(TRACK_DM_TEXT);
    else await handleGroupTrack(message);
    return;
  }
  if (command === "/help" || command === "/commands") {
    await reply("Commands:\n/start — start the bot\n/link CODE — link your QWB account\n/track — track your order\n/help — this list");
    return;
  }
}

// When the bot itself is added to a group, post that group's ID in the
// group so Ryan can copy it into the matching QWB_TG_STAFF_CHAT_ID env var.
async function handleMyChatMember(cm) {
  const chat = cm?.chat;
  if (!chat?.id || chat.type === "private") return;
  const status = cm.new_chat_member?.status;
  if (!["member", "administrator", "creator"].includes(status)) return;
  await tgSend(chat.id,
    `👋 QWB Orders bot is in.\nThis group's ID: ${chat.id}\n\nStaff alerts group? Set QWB_TG_STAFF_CHAT_ID=${chat.id} on apex-dashboard.`)
    .catch((e) => console.error("qwb group ID post:", e.message));
}

// ---------- mount ----------
function webhookUrl() {
  const base = process.env.RENDER_EXTERNAL_URL || "https://apex-dashboard-c0fq.onrender.com";
  return `${base.replace(/\/$/, "")}${TG_ROUTE}`;
}

async function initTelegram() {
  if (!tgToken()) { console.log("qwb bot: TG token missing, Telegram side inert"); return; }
  const me = await tg("getMe");
  console.log(`qwb bot: Telegram online as @${me.username}`);
  await tg("setMyCommands", { commands: TG_COMMANDS }).catch(() => {});
  const payload = { url: webhookUrl(), allowed_updates: ["message", "my_chat_member"] };
  const secret = env("QWB_WEBHOOK_SECRET");
  if (/^[A-Za-z0-9_-]{1,256}$/.test(secret)) payload.secret_token = secret;
  await tg("setWebhook", payload);
  console.log(`qwb bot: Telegram webhook set: ${payload.url}`);
}

function mountQWBBot(app) {
  app.post(ORDERS_ROUTE, async (req, res) => {
    if (!timingSafeEqualStr(req.get("X-Qwb-Webhook-Secret"), env("QWB_WEBHOOK_SECRET"))) {
      return res.sendStatus(401);
    }
    const ev = req.body || {};
    if (!ev.event || !ev.event_id) return res.sendStatus(400);
    res.sendStatus(200);
    try {
      if (await eventSeen(ev.event_id)) return;
      await processOrderEvent(ev);
    } catch (e) { console.error("qwb order event:", e.message); }
  });

  app.post(TG_ROUTE, async (req, res) => {
    const secret = env("QWB_WEBHOOK_SECRET");
    if (/^[A-Za-z0-9_-]{1,256}$/.test(secret) &&
        req.get("X-Telegram-Bot-Api-Secret-Token") !== secret) return res.sendStatus(403);
    res.sendStatus(200);
    try {
      const update = req.body || {};
      if (update.message) await handleTgMessage(update.message);
      if (update.my_chat_member) await handleMyChatMember(update.my_chat_member);
    } catch (e) { console.error("qwb TG update:", e.message); }
  });

  dbInit()
    .then(() => initTelegram())
    .catch((e) => console.error("qwb bot init:", e.message));
  return true;
}

module.exports = {
  mountQWBBot, timingSafeEqualStr, staffText, customerText, staffChatFor,
  flagFor, countryFor, staffOptions, nudgeText, nudgeTgFor, handleTgMessage, TG_COMMANDS,
  TRACK_DM_TEXT, TRACK_GROUP_POINTER, linkTier, PDFHOST_NOTICE, customerAlertsOn, siteBase, handleMyChatMember, TG_ROUTE, ORDERS_ROUTE,
};
