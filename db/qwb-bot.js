// QWB Orders bot — Telegram order alerts only (no lottery).
// Runs on the existing apex-dashboard Render service (no new worker).
//
// Env vars (all set on apex-dashboard):
//   QWB_TG_BOT_TOKEN, QWB_WEBHOOK_SECRET, QWB_SITE_BASE_URL
//   QWB_TG_STAFF_CHAT_ID (main staff alerts group; China + unknown)
//   QWB_TG_STAFF_CHAT_ID_AU / _UK (per-warehouse rooms; defaults below)
//   QWB_CUSTOMER_ALERTS ("on" enables customer DMs; default off = staff only)
"use strict";

const crypto = require("crypto");
const { BLACKLISTED_USERS, blacklistEntry } = require("./blacklist");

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

// Per-warehouse alert rooms (Dec 9): AU and UK alerts go to their own
// private rooms so scoped staff only see their warehouse. China and
// unknown-warehouse alerts stay in the main alerts room.
const AU_ALERTS_CHAT_ID = "-1005966114588"; // QWB Australia Alerts
const UK_ALERTS_CHAT_ID = "-1005904351225"; // QWB UK Alerts
function staffChatFor(ev) {
  const key = countryFor(ev);
  if (key === "AU") return env("QWB_TG_STAFF_CHAT_ID_AU") || AU_ALERTS_CHAT_ID;
  if (key === "UK") return env("QWB_TG_STAFF_CHAT_ID_UK") || UK_ALERTS_CHAT_ID;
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
const mem = { links: new Map(), events: new Set(), welcomes: new Map(), welcomePosts: new Map() };

async function dbInit() {
  if (!pool) { console.warn("qwb bot: no DATABASE_URL, using in-memory store"); return; }
  await pool.query(`CREATE TABLE IF NOT EXISTS qwb_links (
    customer_id TEXT PRIMARY KEY, tg_user_id TEXT)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS qwb_events (
    event_id TEXT PRIMARY KEY, seen_at TIMESTAMPTZ DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS qwb_welcomes (
    user_id TEXT PRIMARY KEY, welcomed_at TIMESTAMPTZ DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS qwb_welcome_posts (
    chat_id TEXT, message_id BIGINT, delete_at TIMESTAMPTZ,
    PRIMARY KEY (chat_id, message_id))`);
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

// Reply in the same topic. Thread 1 is the General topic — Telegram
// rejects message_thread_id 1 on send, so omit it there.
function threadOptions(message) {
  const id = message?.message_thread_id;
  return id && id !== 1 ? { message_thread_id: id } : {};
}

// Staff-alert button when the payload carries staff_url:
// order events get "View order", support events get "View ticket".
const ORDER_EVENTS = new Set([
  "order.placed", "order.proof_uploaded", "order.payment_confirmed",
  "order.shipped", "order.cancelled", "order.delivery_problem", "order.approval_stale",
  "order.high_value_proof",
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

function money(ev, ...fields) {
  for (const f of fields) {
    if (ev[f] != null && ev[f] !== "") return `$${ev[f]} ${ev.currency || "USD"}`;
  }
  return "";
}
function cartItemsText(ev) {
  const items = ev.items || ev.cart_items;
  if (Array.isArray(items) && items.length) {
    const names = items.map((i) => {
      if (typeof i === "string") return i;
      const name = i.name || i.product || i.title || i.sku || "item";
      const qty = i.quantity || i.qty;
      return qty ? `${name} ×${qty}` : name;
    });
    return names.join(", ");
  }
  const count = ev.item_count ?? ev.items_count ?? ev.cart_item_count;
  if (count != null) return `${count} item${Number(count) === 1 ? "" : "s"}`;
  return "";
}
function warehouseLine(ev) {
  const flag = flagFor(ev);
  if (ev.warehouse) return `Warehouse: ${flag ? flag + " " : ""}${ev.warehouse}`;
  return flag ? `Warehouse: ${flag}` : "";
}

function staffText(ev) {
  if (ev.event === "cart.abandoned") {
    const out = ["🛒 Cart abandoned"];
    const wh = warehouseLine(ev); if (wh) out.push(wh);
    const total = money(ev, "cart_total", "total", "amount");
    if (total) out.push(`Cart total: ${total}`);
    const items = cartItemsText(ev);
    if (items) out.push(`Items: ${items}`);
    if (ev.customer_name) out.push(`Customer: ${ev.customer_name}`);
    return out.join("\n");
  }
  if (ev.event === "order.high_value_proof") {
    const out = ["💰 High-value payment proof received"];
    const id = ev.order_id ?? ev.order_number;
    if (id != null && id !== "") out.push(`Order: ${id}`);
    const amount = money(ev, "amount", "total");
    if (amount) out.push(`Amount: ${amount}`);
    const wh = warehouseLine(ev); if (wh) out.push(wh);
    return out.join("\n");
  }
  if (SUPPORT_EVENTS.has(ev.event)) {
    const out = [ev.event === "support.ticket_reply" ? "🎫 Support ticket reply" : "🎫 New support ticket"];
    if (ev.topic) out.push(`Topic: ${ev.topic}`);
    if (ev.subject) out.push(`Subject: ${ev.subject}`);
    if (ev.customer_name) out.push(`Customer: ${ev.customer_name}`);
    if (ev.order_number) out.push(`Order: ${ev.order_number}`);
    return out.join("\n");
  }
  if (ev.event === "order.approval_stale") {
    if (ev.alert_text) return String(ev.alert_text);
    const flag = flagFor(ev);
    const out = ["💰 Payment submitted — still pending approval"];
    if (ev.order_number) out.push(`Order: ${flag ? flag + " " : ""}${ev.order_number}`);
    if (ev.total != null) out.push(`Total: $${ev.total} ${ev.currency || "USD"}`);
    if (ev.hours_waiting != null) out.push(`Proof received ${ev.hours_waiting} hour${ev.hours_waiting === 1 ? "" : "s"} ago. Please approve it in the backend.`);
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

// Dec 29 events. cart.abandoned (~1h and ~24h after leaving):
// staff alert + DM reminder to the linked customer with cart link.
function cartReminderText(ev) {
  const url = httpUrl(ev?.cart_url) || httpUrl(ev?.checkout_url) || httpUrl(ev?.url)
    || (siteBase() ? `${siteBase()}/cart` : "");
  if (!url) return null;
  const total = money(ev, "cart_total", "total", "amount");
  const items = cartItemsText(ev);
  let text = "🛒 You left something in your QWB cart";
  if (items) text += ` (${items})`;
  if (total) text += ` — ${total}`;
  text += `.\nPick up where you left off: ${url}`;
  return text;
}

// payment_request.expiry_warning (halfway + near end of window):
// DM only, exact time remaining from the payload, plain wording.
function timeRemainingText(ev) {
  for (const f of ["time_remaining", "expires_in", "remaining", "time_left"]) {
    if (typeof ev?.[f] === "string" && ev[f].trim()) return ev[f].trim();
  }
  const minutes = ev?.minutes_remaining ?? ev?.remaining_minutes;
  if (minutes != null && Number.isFinite(Number(minutes))) {
    const m = Math.round(Number(minutes));
    if (m < 60) return `${m} minute${m === 1 ? "" : "s"}`;
    const h = Math.floor(m / 60), r = m % 60;
    return `${h} hour${h === 1 ? "" : "s"}${r ? ` ${r} minute${r === 1 ? "" : "s"}` : ""}`;
  }
  const hours = ev?.hours_remaining ?? ev?.remaining_hours;
  if (hours != null && Number.isFinite(Number(hours))) {
    const h = Number(hours);
    return `${h} hour${h === 1 ? "" : "s"}`;
  }
  return "";
}
function expiryWarningText(ev) {
  const url = httpUrl(ev?.status_url) || httpUrl(ev?.status_page_url)
    || httpUrl(ev?.pay_url) || httpUrl(ev?.url);
  const left = timeRemainingText(ev);
  let text = left
    ? `⏳ Your QWB payment window is closing — you have ${left} left to finish your payment.`
    : "⏳ Your QWB payment window is closing soon — please finish your payment.";
  if (url) text += `\nCheck your payment status here: ${url}`;
  return text;
}

async function customerDm(ev, text, label) {
  if (!customerAlertsOn()) { console.log(`qwb ${label} DM skipped: customer alerts off`); return; }
  if (!text) { console.log(`qwb ${label} DM skipped: no text/link in payload`); return; }
  const tgId = await nudgeTgFor(ev);
  if (!tgId) { console.log(`qwb ${label} DM skipped: no telegram id (unlinked customer)`); return; }
  await tgSend(tgId, text).catch((e) => console.error(`qwb ${label} DM:`, e.message));
}

async function processOrderEvent(ev) {
  if (ev.event === "cart.abandoned") {
    await tgStaff(ev, staffText(ev));
    await customerDm(ev, cartReminderText(ev), "cart.abandoned");
    return;
  }
  if (ev.event === "payment_request.expiry_warning") {
    await customerDm(ev, expiryWarningText(ev), "payment_request.expiry_warning");
    return;
  }
  if (ev.event === "order.high_value_proof") {
    // Staff only. No customer DM, nothing sent as Lynn.
    await tgStaff(ev, staffText(ev));
    return;
  }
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

// Ryan (@masta_ryan) is whitelisted by user ID on every guard rule:
// never deleted, never banned, same as admins and bots. He is only a
// normal member in the main QWB group, and was banned there Dec 18.
const WHITELISTED_USER_IDS = new Set([7213362674]);
function isWhitelisted(user) {
  return WHITELISTED_USER_IDS.has(Number(user?.id));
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
  if (!isWhitelisted(message.from) && !isGuardExemptTopic(message)
      && !(await isChatAdmin(message.chat.id, message.from?.id))) {
    await tg("deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
  }
  const sent = await tgSend(message.chat.id, TRACK_GROUP_POINTER,
    threadOptions(message)).catch(() => null);
  if (sent?.message_id) {
    const timer = setTimeout(() => {
      tg("deleteMessage", { chat_id: message.chat.id, message_id: sent.message_id }).catch(() => {});
    }, 30000);
    timer.unref?.();
  }
}

// Welcome post: main QWB group, WELCOME topic (the General topic,
// t.me/c/3803680316/1), right behind
// Rose's welcome. Trigger on the join itself — bots can't see Rose's post.
// Warehouse buttons carry UTM tags so welcome traffic is measurable.
// No bots welcomed, no re-welcome within 24 hours, and our post
// auto-deletes after 12 hours (Rose's posts stay).
const WELCOME_CHAT_ID = "-1003803680316";
// AU WAREHOUSE topic (thread 13): exempt from the spam guard entirely
// since Dec 28 — Simon moderates his own topic, no bot deletions
// there (guard, /track, and group /link handling included).
const AU_WAREHOUSE_THREAD_ID = 13;
function isGuardExemptTopic(message) {
  return String(message?.chat?.id) === WELCOME_CHAT_ID
    && message?.message_thread_id === AU_WAREHOUSE_THREAD_ID;
}
const WELCOME_DEDUPE_MS = 24 * 60 * 60 * 1000;
const WELCOME_DELETE_MS = 12 * 60 * 60 * 1000;
const WELCOME_KEYBOARD = { inline_keyboard: [
  [
    { text: "🇨🇳 China", url: "https://qwbiotech.com/shop?warehouse=china&utm_source=telegram&utm_medium=welcome&utm_campaign=warehouse_china" },
    { text: "🇦🇺 Australia", url: "https://qwbiotech.com/shop?warehouse=australia&utm_source=telegram&utm_medium=welcome&utm_campaign=warehouse_australia" },
    { text: "🇬🇧 UK", url: "https://qwbiotech.com/shop?warehouse=uk&utm_source=telegram&utm_medium=welcome&utm_campaign=warehouse_uk" },
  ],
  [{ text: "🌐 qwbiotech.com", url: "https://qwbiotech.com/?utm_source=telegram&utm_medium=welcome&utm_campaign=website" }],
  [
    { text: "🧪 View COAs", url: "https://qwbiotech.com/coas?utm_source=telegram&utm_medium=welcome&utm_campaign=coas" },
    { text: "📦 Track your order", url: "https://qwbiotech.com/track?utm_source=telegram&utm_medium=welcome&utm_campaign=track" },
  ],
] };

function escapeHtml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function welcomeText(user) {
  const name = user?.username
    ? `@${escapeHtml(user.username)}`
    : `<a href="tg://user?id=${user?.id}">${escapeHtml(user?.first_name || "there")}</a>`;
  return `👋 Welcome to QWB, ${name}!\n\n🛒 Order on our website — pick your warehouse:`;
}

// Atomically claim the welcome slot so the chat_member update and the
// new_chat_members service message for the same join can't double-post.
// Returns a claim stamp, or null if welcomed within the last 24 hours.
async function claimWelcome(userId) {
  if (!pool) {
    const now = Date.now();
    const last = mem.welcomes.get(String(userId));
    if (last && now - last < WELCOME_DEDUPE_MS) return null;
    mem.welcomes.set(String(userId), now);
    return now;
  }
  const r = await pool.query(
    `INSERT INTO qwb_welcomes (user_id, welcomed_at) VALUES ($1, now())
     ON CONFLICT (user_id) DO UPDATE SET welcomed_at = now()
     WHERE qwb_welcomes.welcomed_at <= now() - interval '24 hours'
     RETURNING welcomed_at`, [String(userId)]);
  return r.rows[0]?.welcomed_at || null;
}

async function releaseWelcome(userId, stamp) {
  if (!stamp) return;
  if (!pool) {
    if (mem.welcomes.get(String(userId)) === stamp) mem.welcomes.delete(String(userId));
    return;
  }
  await pool.query("DELETE FROM qwb_welcomes WHERE user_id=$1 AND welcomed_at=$2",
    [String(userId), stamp]).catch(() => {});
}

async function forgetWelcomePost(chatId, messageId) {
  mem.welcomePosts.delete(`${chatId}:${messageId}`);
  if (pool) {
    await pool.query("DELETE FROM qwb_welcome_posts WHERE chat_id=$1 AND message_id=$2",
      [String(chatId), messageId]).catch(() => {});
  }
}

async function deleteWelcomePost(chatId, messageId) {
  try {
    await tg("deleteMessage", { chat_id: chatId, message_id: messageId });
  } catch (e) {
    if (!/not found|can't be deleted|message to delete/i.test(e.message)) {
      console.error("qwb welcome delete:", e.message);
      scheduleWelcomeDelete(chatId, messageId, 10 * 60 * 1000); // retry
      return;
    }
  }
  await forgetWelcomePost(chatId, messageId);
}

function scheduleWelcomeDelete(chatId, messageId, delayMs) {
  const timer = setTimeout(() => { deleteWelcomePost(chatId, messageId).catch(() => {}); },
    Math.max(0, delayMs));
  timer.unref?.();
}

async function rememberWelcomePost(chatId, messageId) {
  const deleteAt = Date.now() + WELCOME_DELETE_MS;
  mem.welcomePosts.set(`${chatId}:${messageId}`, deleteAt);
  if (pool) {
    await pool.query(
      `INSERT INTO qwb_welcome_posts (chat_id, message_id, delete_at)
       VALUES ($1,$2, now() + interval '12 hours')
       ON CONFLICT (chat_id, message_id) DO NOTHING`,
      [String(chatId), messageId]).catch((e) => console.error("qwb welcome post save:", e.message));
  }
  scheduleWelcomeDelete(chatId, messageId, WELCOME_DELETE_MS);
}

// After a restart, re-arm deletion for welcome posts still up and clear
// any that came due while the service was down.
async function restoreWelcomePosts() {
  if (!pool) return;
  const r = await pool.query("SELECT chat_id, message_id, delete_at FROM qwb_welcome_posts");
  for (const row of r.rows) {
    scheduleWelcomeDelete(row.chat_id, Number(row.message_id),
      new Date(row.delete_at).getTime() - Date.now());
  }
}

async function welcomeUser(user) {
  if (!user?.id || user.is_bot) return false;
  const stamp = await claimWelcome(user.id);
  if (!stamp) return false;
  try {
    // No message_thread_id: WELCOME is the General topic, and Telegram
    // rejects thread 1 with "message thread not found" (Dec 8 joins).
    // Omitting it lands the post in General.
    const sent = await tgSend(WELCOME_CHAT_ID, welcomeText(user), {
      parse_mode: "HTML",
      reply_markup: WELCOME_KEYBOARD,
    });
    if (sent?.message_id) await rememberWelcomePost(WELCOME_CHAT_ID, sent.message_id);
    return true;
  } catch (e) {
    console.error("qwb welcome send:", e.message);
    await releaseWelcome(user.id, stamp);
    return false;
  }
}

function joinedStatus(member) {
  if (!member) return false;
  if (member.status === "restricted") return member.is_member !== false;
  return ["member", "administrator", "creator"].includes(member.status);
}

// Join blacklist (db/blacklist.js): listed joiner is banned at once,
// messages revoked, logged to staff like a guard ban, no welcome.
// Whitelisted Ryan is never banned. Global Net itself is not
// accessible; BadBot in the group is the route to that list.
async function blacklistBan(user, chat) {
  const entry = blacklistEntry(user);
  if (!entry || isWhitelisted(user) || user?.is_bot) return false;
  let banned = false;
  try {
    await tg("banChatMember", { chat_id: chat.id, user_id: user.id, revoke_messages: true });
    banned = true;
  } catch (e) { console.error("qwb blacklist ban:", e.message); }
  await logGuardBan({ from: user, chat }, "blacklist join check", banned,
    `(no message — join check) ${entry.reason}`);
  return true;
}

// Startup sweep: ban listed accounts already sitting in the main
// group (e.g. @Pep4Res, Dec 19). Already-out accounts just log.
async function enforceBlacklist() {
  for (const entry of BLACKLISTED_USERS) {
    try {
      const m = await tg("getChatMember", { chat_id: WELCOME_CHAT_ID, user_id: entry.id });
      if (["member", "restricted"].includes(m?.status)) {
        await blacklistBan(m.user || { id: entry.id, username: entry.username },
          { id: WELCOME_CHAT_ID, title: "Quanzhou Wuyou Biotechnology Co., Ltd.2.0" });
      } else {
        console.log(`qwb blacklist: @${entry.username} (${entry.id}) status=${m?.status}, not in main group`);
      }
    } catch (e) {
      console.log(`qwb blacklist: @${entry.username} (${entry.id}) not reachable in main group: ${e.message}`);
    }
  }
}

async function handleChatMember(cm) {
  if (String(cm?.chat?.id) !== WELCOME_CHAT_ID) return;
  if (joinedStatus(cm.old_chat_member) || !joinedStatus(cm.new_chat_member)) return;
  if (await blacklistBan(cm.new_chat_member.user, cm.chat)) return;
  await welcomeUser(cm.new_chat_member.user);
}

async function handleNewChatMembers(message) {
  if (String(message?.chat?.id) !== WELCOME_CHAT_ID) return;
  for (const user of message.new_chat_members || []) {
    if (await blacklistBan(user, message.chat)) continue;
    await welcomeUser(user);
  }
}

// Spam guard. Ban tier (delete + ban + standing notice): pdfhost.io
// links, forum/community promos, mention-spam pitches. Tier 2: any
// other non-allowlisted link = silent delete (live since Dec 3).
// No username in the main group: plain text is allowed; links,
// @mentions, and media = silent delete, no notice, no ban
// (spam still bans). Dec 10: members were freaking out over the notice.
// Dec 19: CUSTOMER REVIEW topic (thread 14) is exempt from the media
// part — no-username customers can post review photos/videos there.
// Links/mentions still delete there; spam rules still ban there.
// Dec 28: AU WAREHOUSE topic (thread 13) exempt entirely — Simon
// moderates his own topic, no bot deletions there.
// Admins, bots, and whitelisted Ryan are exempt throughout;
// qwbiotech.com links allowed. Every guard ban and deletion is
// logged to the main staff alerts room (who, rule, topic, text).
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

function messageText(message) {
  return [message.text, message.caption].filter(Boolean).join("\n");
}

// Promoting another peptide forum/community/group/channel. Match the
// pattern, not one exact phrase — wording rotates.
const FORUM_PROMO_RES = [
  /\b(?:peptides?|glp(?:-?1)?)\b[^.!?\n]{0,25}\b(?:forum|community|group|channel)\b/i,
  /\b(?:forum|community|group|channel)\b[^.!?\n]{0,25}\b(?:peptides?|glp(?:-?1)?)\b/i,
  /\b(?:join|come join)\s+(?:our|my|the new|a new|another)\b[^.!?\n]{0,30}\b(?:forum|community|group|channel|discord)\b/i,
  /\b(?:check out|visit|follow|subscribe to|head over to)\b[^.!?\n]{0,40}\b(?:forum|community|channel|discord)\b/i,
  /\b(?:great|best|amazing|awesome|new|another)\s+(?:peptide\s+)?(?:forum|community|channel)\b/i,
  /\b(?:forum|community|group|channel|source|seller|vendor)\b[^.!?\n]{0,60}\bworth checking out\b/i,
  /\bworth checking out\b[^.!?\n]{0,60}\b(?:forum|community|group|channel|source|seller|vendor)\b/i,
  /\b(?:forum|community|channel)\b[^.!?\n]{0,30}\b(?:join us|sign up|register|check it out)\b/i,
];
function isForumPromo(text) {
  return FORUM_PROMO_RES.some((re) => re.test(text || ""));
}

// Mention-spam: the same @handle repeated (3+), or a pitch aimed at a
// handle ("DM @x", "click @x", "@x best seller"). Pitch targets are
// returned for an admin check — pitching an admin for help is not spam.
function mentionAnalysis(message) {
  const text = messageText(message);
  const mentions = [];
  for (const m of text.matchAll(/@([A-Za-z0-9_]{5,})/g)) {
    mentions.push({ handle: m[1].toLowerCase(), index: m.index, length: m[0].length });
  }
  for (const [body, entities] of [[message.text, message.entities], [message.caption, message.caption_entities]]) {
    for (const e of entities || []) {
      if (e.type === "text_mention" && e.user?.id) {
        mentions.push({ userId: e.user.id, index: e.offset, length: e.length });
      }
    }
  }
  const usable = mentions.filter((m) => m.handle !== "qwbordersbot");
  const counts = new Map();
  for (const m of usable) {
    const key = m.handle || `id:${m.userId}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const repeated = [...counts.values()].some((n) => n >= 3);
  const pitch = [];
  for (const m of usable) {
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    const after = text.slice(m.index + m.length, m.index + m.length + 40);
    const pitchBefore = /\b(?:click|message|dm|contact|talk to|order from|buy from|check out|follow|join|text|ping|seller|vendor|supplier|source)\b[^@.!?\n]{0,25}$/i.test(before);
    const pitchAfter = /^\W{0,3}(?:dm|message|contact|order|buy|click|for orders?|for pricing|best prices?|seller|vendor|supplier)\b/i.test(after);
    if (pitchBefore || pitchAfter) pitch.push(m);
  }
  return { repeated, pitch };
}

async function pitchMentionIsSpam(chatId, pitch) {
  for (const m of pitch) {
    let userId = m.userId;
    if (!userId && m.handle) {
      try {
        const chat = await tg("getChat", { chat_id: `@${m.handle}` });
        userId = chat?.id;
      } catch { return true; } // pitch to an outside handle
    }
    if (userId && (await isChatAdmin(chatId, userId))) continue;
    return true;
  }
  return false;
}

// Content a no-username account may not post: any link (qwbiotech.com
// included), any @mention (the bot itself excepted, so commands work),
// and any photo/video/media. In CUSTOMER REVIEW (thread 14) photos and
// videos are allowed; links/mentions in the caption still count.
// Dec 30: mentions of staff/reps/admins are whitelisted — a
// no-username customer tagging Simon/Sion/Lance/Selina or an admin
// for help is not deleted. Other mentions/links still delete.
const CUSTOMER_REVIEW_THREAD_ID = 14;
const MEDIA_FIELDS = ["photo", "video", "animation", "document", "sticker",
  "voice", "audio", "video_note"];
const STAFF_MENTION_HANDLES = new Set([
  "qwbordersbot",
  "simonpepfarmoffical", // Simon, AUS REP (spelling as shown)
  "battalionuk", // Sion, UK REP
  "lancecontus", // Lance
  "selina040", // Selina, Admin
]);
const STAFF_MENTION_IDS = new Set([8473162400, 6961305060, 6544937901, 8818361720]);
let adminMentionCache = { at: 0, handles: new Set(), ids: new Set() };
async function adminMentions() {
  if (Date.now() - adminMentionCache.at < 10 * 60 * 1000) return adminMentionCache;
  try {
    const admins = await tg("getChatAdministrators", { chat_id: WELCOME_CHAT_ID });
    const handles = new Set(), ids = new Set();
    for (const a of admins || []) {
      if (a.user?.username) handles.add(a.user.username.toLowerCase());
      if (a.user?.id) ids.add(Number(a.user.id));
    }
    adminMentionCache = { at: Date.now(), handles, ids };
  } catch (e) { console.error("qwb admin list:", e.message); }
  return adminMentionCache;
}
// True when the message mentions people and every mention is staff,
// a rep, an admin, or the bot itself.
async function staffOnlyMentions(message) {
  const handles = [...messageText(message).matchAll(/@([A-Za-z0-9_]{5,})/g)]
    .map((m) => m[1].toLowerCase());
  const ids = [];
  for (const entities of [message.entities, message.caption_entities]) {
    for (const e of entities || []) {
      if (e.type === "text_mention" && e.user?.id) ids.push(Number(e.user.id));
    }
  }
  if (!handles.length && !ids.length) return false;
  const admins = await adminMentions();
  return handles.every((h) => STAFF_MENTION_HANDLES.has(h) || admins.handles.has(h))
    && ids.every((id) => STAFF_MENTION_IDS.has(id) || admins.ids.has(id));
}
function noUsernameRestricted(message, allowPhotoVideo = false, mentionsAllowed = false) {
  const media = allowPhotoVideo
    ? MEDIA_FIELDS.filter((f) => f !== "photo" && f !== "video")
    : MEDIA_FIELDS;
  if (media.some((f) => message[f])) return true;
  if (linkHosts(message).length) return true;
  for (const entities of [message.entities, message.caption_entities]) {
    for (const e of entities || []) {
      if (e.type === "url" || e.type === "text_link") return true;
      if (mentionsAllowed) continue;
      if (e.type === "text_mention") return true;
      if (e.type === "mention") {
        const body = entities === message.entities ? message.text : message.caption;
        const handle = String(body || "").slice(e.offset, e.offset + e.length).replace(/^@/, "").toLowerCase();
        if (handle !== "qwbordersbot") return true;
      }
    }
  }
  if (mentionsAllowed) return false;
  for (const m of messageText(message).matchAll(/(^|[^\w@])@([A-Za-z0-9_]{5,})/g)) {
    if (m[2].toLowerCase() !== "qwbordersbot") return true;
  }
  return false;
}

// @dapengsupplybot mention (Dec 29): delete + ban on first mention,
// including comma/dot/space variants (dapeng,supplybot etc.).
// Admins, bots, Ryan exempt; AU WAREHOUSE topic 13 exempt entirely.
const DAPENG_RE = /@?dapeng[\s.,_-]*supplybot/i;
function mentionsDapeng(message) {
  const texts = [message.text, message.caption].filter(Boolean);
  if (texts.some((t) => DAPENG_RE.test(t))) return true;
  const ents = [...(message.entities || []), ...(message.caption_entities || [])];
  return ents.some((e) => DAPENG_RE.test(e.url || "") || (e.user && DAPENG_RE.test(e.user.username || "")));
}

const SERVICE_FIELDS = ["left_chat_member", "pinned_message", "new_chat_title",
  "new_chat_photo", "delete_chat_photo", "group_chat_created",
  "supergroup_chat_created", "channel_chat_created", "forum_topic_created",
  "forum_topic_edited", "forum_topic_closed", "forum_topic_reopened",
  "general_forum_topic_hidden", "general_forum_topic_unhidden"];

// Staff-visible guard log: main alerts room + console, every guard
// ban and (since Dec 28) every guard deletion, with topic and rule.
async function logGuardAction(message, rule, kind, ok, textOverride) {
  const from = message.from || {};
  const who = [from.first_name, from.last_name].filter(Boolean).join(" ") || "(no name)";
  const handle = from.username ? `@${from.username}` : "(no username)";
  const media = MEDIA_FIELDS.find((f) => message[f]);
  const text = textOverride || messageText(message).slice(0, 500) || (media ? `(${media}, no caption)` : "(no text)");
  console.log(`qwb guard ${kind}: rule=${rule} ${kind === "ban" ? "banned" : "deleted"}=${ok} user=${from.id} username=${from.username || "-"} chat=${message.chat.id} topic=${message.message_thread_id || "-"} text=${JSON.stringify(text)}`);
  const staffChat = env("QWB_TG_STAFF_CHAT_ID");
  if (!staffChat) return;
  const heading = kind === "ban"
    ? (ok ? "🚫 QWB guard ban" : "⚠️ QWB guard ban FAILED")
    : (ok ? "🗑 QWB guard delete" : "⚠️ QWB guard delete FAILED");
  const lines = [
    heading,
    `Who: ${who} (${handle}) · ID ${from.id}`,
    `Rule: ${rule}`,
    `Chat: ${message.chat.title || message.chat.id}${message.message_thread_id ? ` · topic ${message.message_thread_id}` : ""}`,
    `Message: ${text}`,
  ];
  await tgSend(staffChat, lines.join("\n")).catch((e) => console.error("qwb guard log:", e.message));
}
async function logGuardBan(message, rule, banned, textOverride) {
  await logGuardAction(message, rule, "ban", banned, textOverride);
}

async function moderateGroupMessage(message) {
  if (message.chat.type === "private" || message.sender_chat || message.from?.is_bot) return false;
  if (isWhitelisted(message.from)) return false;
  if (isGuardExemptTopic(message)) return false;
  if (SERVICE_FIELDS.some((f) => message[f])) return false;
  const inMain = String(message.chat.id) === WELCOME_CHAT_ID;
  const tier = linkTier(message);
  const forum = inMain && isForumPromo(messageText(message));
  const mention = inMain ? mentionAnalysis(message) : { repeated: false, pitch: [] };
  const inReview = inMain && message.message_thread_id === CUSTOMER_REVIEW_THREAD_ID;
  const staffMentions = inMain && await staffOnlyMentions(message);
  const noUsername = inMain && !message.from?.username
    && noUsernameRestricted(message, inReview, staffMentions);
  if (staffMentions) { mention.repeated = false; mention.pitch = []; }
  const dapeng = inMain && mentionsDapeng(message);
  let banRule = dapeng ? "@dapengsupplybot mention"
    : tier === 1 ? "pdfhost link"
    : forum ? "forum/community promo"
    : mention.repeated ? "mention spam (repeated @handle)" : null;
  if (!banRule && !mention.pitch.length && !noUsername && tier !== 2) return false;
  if (await isChatAdmin(message.chat.id, message.from?.id)) return false;
  if (!banRule && mention.pitch.length) {
    if (await pitchMentionIsSpam(message.chat.id, mention.pitch)) {
      banRule = "mention spam (pitch @handle)";
    } else if (!noUsername && tier !== 2) return false;
  }
  let deleted = false;
  try {
    await tg("deleteMessage", { chat_id: message.chat.id, message_id: message.message_id });
    deleted = true;
  } catch (e) { console.error("qwb guard delete:", e.message); }
  if (banRule && message.from?.id) {
    let banned = false;
    try {
      await tg("banChatMember", { chat_id: message.chat.id, user_id: message.from.id });
      banned = true;
    } catch (e) { console.error("qwb spam ban:", e.message); }
    await logGuardBan(message, banRule, banned);
    if (banned && banRule !== "@dapengsupplybot mention") {
      await tgSend(message.chat.id, PDFHOST_NOTICE, threadOptions(message)).catch(() => {});
    }
  } else {
    // Non-ban deletion (tier-2 link / no-username restricted): silent
    // in the group, logged to staff with topic and rule.
    const rules = [];
    if (noUsername) rules.push("no-username restricted");
    if (tier === 2) rules.push("link (tier 2)");
    await logGuardAction(message, rules.join(" + ") || "guard delete", "delete", deleted);
  }
  return true;
}

async function handleTgMessage(message) {
  if (!message?.chat?.id) return;
  if (message.new_chat_members?.length) { await handleNewChatMembers(message); return; }
  const isPrivate = message.chat.type === "private";
  // Moderation first, even for media with no caption (no-username rule).
  if (!isPrivate && (await moderateGroupMessage(message))) return;
  if (!message.text && !message.caption) return;
  const parts = (message.text || "").trim().split(/\s+/).filter(Boolean);
  const command = (parts[0] || "").toLowerCase().split("@")[0];
  const reply = (t) => tgSend(message.chat.id, t, threadOptions(message));
  const hasStartPayload = command === "/start" && Boolean(parts[1]);
  if (!isPrivate && (command === "/link" || hasStartPayload)) {
    if (!isWhitelisted(message.from) && !isGuardExemptTopic(message)) {
      await tg("deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
    }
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
  const payload = { url: webhookUrl(), allowed_updates: ["message", "my_chat_member", "chat_member"] };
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
      if (update.chat_member) await handleChatMember(update.chat_member);
    } catch (e) { console.error("qwb TG update:", e.message); }
  });

  dbInit()
    .then(() => restoreWelcomePosts())
    .then(() => initTelegram())
    .then(() => enforceBlacklist())
    .catch((e) => console.error("qwb bot init:", e.message));
  return true;
}

module.exports = {
  mountQWBBot, timingSafeEqualStr, staffText, customerText, staffChatFor,
  flagFor, countryFor, staffOptions, nudgeText, nudgeTgFor, handleTgMessage, TG_COMMANDS,
  TRACK_DM_TEXT, TRACK_GROUP_POINTER, linkTier, PDFHOST_NOTICE, customerAlertsOn, siteBase, handleMyChatMember, TG_ROUTE, ORDERS_ROUTE,
  WELCOME_CHAT_ID, WELCOME_KEYBOARD, welcomeText, welcomeUser, handleChatMember, handleNewChatMembers,
  AU_ALERTS_CHAT_ID, UK_ALERTS_CHAT_ID, isForumPromo, mentionAnalysis, moderateGroupMessage, noUsernameRestricted,
  WHITELISTED_USER_IDS, isWhitelisted, logGuardBan, logGuardAction, CUSTOMER_REVIEW_THREAD_ID,
  AU_WAREHOUSE_THREAD_ID, isGuardExemptTopic,
  blacklistBan, enforceBlacklist, processOrderEvent, cartReminderText,
  expiryWarningText, timeRemainingText, mentionsDapeng,
  STAFF_MENTION_HANDLES, STAFF_MENTION_IDS, staffOnlyMentions,
};
