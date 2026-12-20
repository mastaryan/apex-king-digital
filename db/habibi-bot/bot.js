// Habibi Labs / The Apothecary — live Telegram bot (@HabibiLabsBot).
// Runs in Ameir's live Apothecary group. Watches the ARC November GB
// form (read-only) and the habibilabs.net order feed, alerts staff
// to site orders and new COAs in the alerts topic, and answers
// /track + /orders privately in DM. GB counts are ops-only
// (/gbstatus in DM) — nothing about the group buy posts publicly.
//
// DESIGN LAW: this bot is an order-taker and record-keeper, NEVER a
// cashier. No payment handling, no payment handles, no proof files —
// money always moves person-to-person outside the bot. Public posts
// show counts and order codes only; a buyer's own items and tracking
// appear only in a DM with that buyer.
//
// Long polling, no webhook. Storage: local store.json.
// Moved Dec 9, 2026 into apex-dashboard with the other bots (one
// service, each brand its own bot/token) — the apothecary-bot
// worker is retired. Env vars are HABIBI_-prefixed here. This
// module must never exit the process: it shares the service.
'use strict';

const fs = require('fs');
const path = require('path');
const TelegramBot = require('node-telegram-bot-api');

const SEED_GB = JSON.parse(fs.readFileSync(path.join(__dirname, 'seed-gb.json'), 'utf8'));
const STORE_FILE = path.join(__dirname, 'store.json');
const PLACEHOLDER = 'SET_ME';

const TOKEN = (process.env.HABIBI_TG_BOT_TOKEN || '').trim();
const EZ_KEY = (process.env.HABIBI_EZFORMZ_API_KEY || '').trim();
const POLL_INTERVAL_MS = parseInt(process.env.HABIBI_POLL_INTERVAL_MS || '120000', 10) || 120000;
// The ARC November GB form carries REAL customer orders. Read-only,
// always. It is the only EZFormz form this bot reads.
const GB_FORM_ID = (process.env.HABIBI_GB_FORM_ID || '180a2a55-d170-48a8-9d03-c299612952fe').trim();
const OPS_CHAT_ID = (process.env.HABIBI_OPS_CHAT_ID || '').trim();
// Ameir (group owner, @USSLiberty702) also gets /gbstatus in his
// own DM. AMEIR_CHAT_ID pins his numeric id when set; until then
// his DM is recognized by username on first contact.
const AMEIR_CHAT_ID = (process.env.HABIBI_AMEIR_CHAT_ID || '').trim();
const AMEIR_USERNAME = 'ussliberty702';
// CRITICAL SAFETY: buyer DMs stay OFF unless LIVE_DMS=on. While off,
// any DM the bot would send a real buyer is rerouted to OPS_CHAT_ID
// with a "WOULD DM @username:" prefix.
const LIVE_DMS = (process.env.HABIBI_LIVE_DMS || 'off').trim().toLowerCase() === 'on';

// ---------- Habibi Labs site integration ----------
// The bot reads the Habibi Labs website (habibilabs.net): site order
// events alert the live group's alerts topic, linked customers get
// buyer DMs, and /track + /orders answer from site orders alongside
// the November GB. Disabled unless BOTH the shared key and the
// alerts chat are set.
const SITE_API_BASE = (process.env.HABIBI_SITE_API_BASE || 'https://habibilabs.net').trim().replace(/\/+$/, '');
const BOT_API_KEY = (process.env.HABIBI_BOT_API_KEY || '').trim();
const SITE_ALERTS_CHAT_ID = (process.env.HABIBI_SITE_ALERTS_CHAT_ID || '').trim();
// Main Apothecary group: the link grant verifies membership
// HERE, not in the staff alerts chat. Unset = no grant.
const SITE_GROUP_ID = (process.env.HABIBI_SITE_GROUP_ID || '').trim();
// Thread id of the alerts topic in the live group (capture with
// /whereami there). Empty = alerts post to the chat's General area.
const SITE_ALERTS_TOPIC_ID = (process.env.HABIBI_SITE_ALERTS_TOPIC_ID || '').trim();
// Staff alert topics (alerts room): order cards to Orders,
// support cards to Support. Nothing posts to the alerts room's
// old COAs/Group Buys topics — retired 2026-12-08.
const SITE_ORDERS_TOPIC_ID = (process.env.HABIBI_SITE_ORDERS_TOPIC_ID || '').trim() || SITE_ALERTS_TOPIC_ID;
const SITE_SUPPORT_TOPIC_ID = (process.env.HABIBI_SITE_SUPPORT_TOPIC_ID || '').trim() || SITE_ALERTS_TOPIC_ID;
const SITE_TOPICS = {
  alerts: SITE_ALERTS_TOPIC_ID,
  orders: SITE_ORDERS_TOPIC_ID,
  support: SITE_SUPPORT_TOPIC_ID,
};
// Member announcements (main group, SITE_GROUP_ID): COA topic,
// group buy topic, store/new-drops topic. Configurable so they
// can be repointed without a code redeploy.
const MEMBER_COA_TOPIC_ID = (process.env.HABIBI_MEMBER_COA_TOPIC_ID || '5').trim();
const MEMBER_GB_TOPIC_ID = (process.env.HABIBI_MEMBER_GB_TOPIC_ID || '9700').trim();
const MEMBER_STORE_TOPIC_ID = (process.env.HABIBI_MEMBER_STORE_TOPIC_ID || '2797').trim();
const MEMBER_ANNOUNCE_TOPIC_ID = (process.env.HABIBI_MEMBER_ANNOUNCE_TOPIC_ID || '2').trim();
const MEMBER_CHINA_TOPIC_ID = (process.env.HABIBI_MEMBER_CHINA_TOPIC_ID || '').trim();
const MEMBER_TOPICS = {
  coa: MEMBER_COA_TOPIC_ID,
  groupBuy: MEMBER_GB_TOPIC_ID,
  store: MEMBER_STORE_TOPIC_ID,
  announce: MEMBER_ANNOUNCE_TOPIC_ID,
  china: MEMBER_CHINA_TOPIC_ID,
};
// Discord mirror (Dec 18): same site events, second delivery
// target. Channel IDs default to the Habibi Labs server build.
const DISCORD_TOKEN = (process.env.HABIBI_DISCORD_TOKEN || '').trim();
const DISCORD_GUILD_ID = (process.env.HABIBI_DISCORD_GUILD_ID || '1583676748653011137').trim();
const DISCORD_CHANNELS = {
  usaWarehouse: (process.env.HABIBI_DISCORD_USA_CHANNEL_ID || '1583678829178650694').trim(),
  chinaWarehouse: (process.env.HABIBI_DISCORD_CHINA_CHANNEL_ID || '1583689308332761259').trim(),
  coa: (process.env.HABIBI_DISCORD_COA_CHANNEL_ID || '1583678992907767898').trim(),
  groupBuys: (process.env.HABIBI_DISCORD_GB_CHANNEL_ID || '1583679153650012310').trim(),
  newInStock: (process.env.HABIBI_DISCORD_STORE_CHANNEL_ID || '1583679305668366386').trim(),
  apothecary: (process.env.HABIBI_DISCORD_APOTHECARY_CHANNEL_ID || '1583679779561799812').trim(),
  staffOrders: (process.env.HABIBI_DISCORD_STAFF_ORDERS_CHANNEL_ID || '1583680978205933639').trim(),
  staffSupport: (process.env.HABIBI_DISCORD_STAFF_SUPPORT_CHANNEL_ID || '1583681140437418014').trim(),
};
function discordChannelForAction(a) {
  if (!a) return null;
  if (a.to === 'room') {
    return String(a.topicId) === String(SITE_TOPICS.support)
      ? DISCORD_CHANNELS.staffSupport : DISCORD_CHANNELS.staffOrders;
  }
  if (a.to === 'member') {
    const t = String(a.topicId);
    if (t === String(MEMBER_TOPICS.coa)) return DISCORD_CHANNELS.coa;
    if (t === String(MEMBER_TOPICS.groupBuy)) return DISCORD_CHANNELS.groupBuys;
    if (t === String(MEMBER_TOPICS.china) && MEMBER_TOPICS.china) return DISCORD_CHANNELS.chinaWarehouse;
    if (t === String(MEMBER_TOPICS.store)) {
      return String(a.text || '').startsWith('New in the Apothecary')
        ? DISCORD_CHANNELS.apothecary : DISCORD_CHANNELS.newInStock;
    }
    return DISCORD_CHANNELS.usaWarehouse;
  }
  return null;
}
function discordText(a) {
  let text = String(a.text || '')
    .replace(/<a href="([^"]+)">([^<]+)<\/a>/g, '[$2]($1)')
    .replace(/<\/?b>/g, '**').replace(/<\/?i>/g, '*')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  if (a.button && a.button.url) text += '\n[' + a.button.text + '](' + a.button.url + ')';
  return text.slice(0, 1900);
}
let discordClient = null;
function startDiscordMirror() {
  if (!DISCORD_TOKEN || discordClient) return;
  try {
    const { Client, GatewayIntentBits } = require('discord.js');
    discordClient = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessageReactions, GatewayIntentBits.GuildMessages], partials: ['MESSAGE', 'REACTION', 'USER'] });
    discordClient.once('ready', async () => {
      console.error('[habibi] Discord mirror online as ' + discordClient.user.tag);
      try {
        const guild = await discordClient.guilds.fetch(DISCORD_GUILD_ID);
        await guild.commands.set([
          { name: 'connect', description: 'Connect your Habibi Labs website account',
            options: [{ name: 'code', description: 'Code from your account page at habibilabs.net', type: 3, required: true }] },
          { name: 'track', description: 'Your orders + tracking (private)' },
          { name: 'orders', description: 'Your website orders (private)' },
          { name: 'help', description: 'What this bot does' },
        ]);
        console.error('[habibi] Discord /connect registered in guild ' + DISCORD_GUILD_ID);
      } catch (e) { console.error('[habibi] Discord command registration failed:', e.message); }
    });
    discordClient.on('interactionCreate', async (interaction) => {
      if (!interaction.isChatInputCommand()) return;
      if (interaction.commandName === 'help') {
        await interaction.reply({ ephemeral: true, content:
          'Habibi Labs bot\n/connect code — link your habibilabs.net account\n/track — your orders + tracking\n/orders — your website orders\nSupport tickets: https://habibilabs.net/account.html#acctSupport' });
        return;
      }
      if (interaction.commandName === 'track' || interaction.commandName === 'orders') {
        await interaction.deferReply({ ephemeral: true });
        try {
          const res = await createSiteClient({}).ordersForDiscord(interaction.user.id);
          if (!res || !res.linked) {
            await interaction.editReply('No Habibi Labs account is linked to this Discord yet. Run /connect with the code from your account page at habibilabs.net.');
            return;
          }
          const orders = Array.isArray(res.orders) ? res.orders : [];
          if (!orders.length) { await interaction.editReply('No website orders on your account yet.'); return; }
          await interaction.editReply(orders.slice(0, 10).map((o) =>
            '**' + o.code + '** — ' + o.status +
            (o.tracking_number ? '\nTracking: ' + o.tracking_number + (o.carrier ? ' (' + o.carrier + ')' : '') : '')
          ).join('\n\n').slice(0, 1900));
        } catch (e) {
          console.error('[habibi] Discord /track failed:', e.message);
          await interaction.editReply('Order lookup failed just now. Try again in a minute, or check your account at habibilabs.net.');
        }
        return;
      }
      if (interaction.commandName !== 'connect') return;
      await interaction.deferReply({ ephemeral: true });
      const code = interaction.options.getString('code', true).trim().toUpperCase();
      try {
        const client = createSiteClient({});
        const res = await client.discordLink(code, interaction.user.id, interaction.user.username);
        const member = interaction.member;
        if (member && member.roles) {
          const verified = interaction.guild.roles.cache.find((r) => r.name === 'Verified');
          if (verified) await member.roles.add(verified).catch(() => {});
          const apoth = interaction.guild.roles.cache.find((r) => r.name === 'Apothecary Access');
          if (apoth) {
            if (res && res.apothecary_entitled) await member.roles.add(apoth).catch(() => {});
            else await member.roles.remove(apoth).catch(() => {});
          }
        }
        await interaction.editReply('Connected. Your Verified role is on — member channels are unlocked.' +
          (res && res.apothecary_entitled ? ' Apothecary Access is on too.' : ''));
      } catch (e) {
        const msg = e.status === 404 ? 'That code did not match an account. Get a fresh code from your account page at habibilabs.net and try again.'
          : e.status === 409 ? 'This Discord account is already linked to a different Habibi Labs account. Disconnect it there first, or contact support.'
          : 'Connect failed just now. Try again in a minute.';
        console.error('[habibi] Discord /connect failed:', e.message);
        await interaction.editReply(msg);
      }
    });
    const PING_ROLES = { '📦': 'Stock Alerts Ping', '🛒': 'Group Buys Ping' };
    async function pingRoleToggle(reaction, user, add) {
      try {
        if (user.bot) return;
        const roleName = PING_ROLES[reaction.emoji.name];
        if (!roleName) return;
        if (reaction.partial) await reaction.fetch();
        const msg = reaction.message;
        if (msg.partial) await msg.fetch();
        if (!String(msg.content || '').startsWith('Tap to get pinged')) return;
        const member = await msg.guild.members.fetch(user.id).catch(() => null);
        const role = msg.guild.roles.cache.find((r) => r.name === roleName);
        if (!member || !role) return;
        if (add) await member.roles.add(role).catch(() => {});
        else await member.roles.remove(role).catch(() => {});
      } catch (e) { console.error('[habibi] ping role failed:', e.message); }
    }
    discordClient.on('messageCreate', (m) => {
      // #connect: plain-text codes get deleted, slash prompt only.
      if (m.channelId === '1583678287132229712' && !m.author.bot) {
        m.delete().catch(() => {});
      }
    });
    discordClient.on('messageReactionAdd', (r, u) => pingRoleToggle(r, u, true));
    discordClient.on('messageReactionRemove', (r, u) => pingRoleToggle(r, u, false));
    discordClient.on('error', (e) => console.error('[habibi] Discord error:', e.message));
    discordClient.login(DISCORD_TOKEN).catch((e) => {
      console.error('[habibi] Discord login failed:', e.message); discordClient = null;
    });
  } catch (e) { console.error('[habibi] Discord mirror unavailable:', e.message); }
}
async function mirrorToDiscord(a) {
  const channelId = a.discordChannelId || discordChannelForAction(a);
  if (!channelId || !discordClient || !discordClient.isReady()) return;
  try {
    const ch = await discordClient.channels.fetch(channelId);
    if (!ch) return;
    const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
    const embed = new EmbedBuilder().setColor(0xC9A227)
      .setDescription(discordText(Object.assign({}, a, { button: null })).slice(0, 4000));
    const payload = { embeds: [embed] };
    const pingRole = channelId === DISCORD_CHANNELS.newInStock ? 'Stock Alerts Ping'
      : channelId === DISCORD_CHANNELS.groupBuys ? 'Group Buys Ping' : null;
    if (pingRole && ch.guild) {
      const role = ch.guild.roles.cache.find((r) => r.name === pingRole);
      if (role) payload.content = '<@&' + role.id + '>';
    }
    if (a.button && a.button.url) {
      payload.components = [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel(String(a.button.text).slice(0, 80))
          .setStyle(ButtonStyle.Link).setURL(a.button.url))];
    }
    const sent = await ch.send(payload);
    if (channelId === DISCORD_CHANNELS.staffSupport && sent.startThread) {
      const name = (String(a.text || '').match(/ticket #?(\S+)/i) || [])[1];
      await sent.startThread({ name: ('Support ticket ' + (name || '')).trim().slice(0, 90) }).catch(() => {});
    }
  } catch (e) { console.error('[habibi] Discord mirror failed:', e.message); }
}

async function discordDm(a) {
  if (!discordClient || !discordClient.isReady()) return;
  try {
    const user = await discordClient.users.fetch(String(a.discordUserId));
    const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
    const embed = new EmbedBuilder().setColor(0xC9A227)
      .setDescription(discordText(Object.assign({}, a, { button: null })).slice(0, 4000));
    const payload = { embeds: [embed] };
    if (a.button && a.button.url) {
      payload.components = [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel(String(a.button.text).slice(0, 80))
          .setStyle(ButtonStyle.Link).setURL(a.button.url))];
    }
    await user.send(payload);
  } catch (e) { console.error('[habibi] Discord DM failed:', e.message); }
}
async function discordVerifiedCustomer(ev) {
  if (!discordClient || !discordClient.isReady() || !ev.discord_user_id) return;
  try {
    const guild = await discordClient.guilds.fetch(DISCORD_GUILD_ID);
    const member = await guild.members.fetch(String(ev.discord_user_id)).catch(() => null);
    const role = guild.roles.cache.find((r) => r.name === 'Verified Customer');
    if (member && role) await member.roles.add(role).catch(() => {});
  } catch (e) { console.error('[habibi] Verified Customer failed:', e.message); }
}
async function discordRoleSync(ev) {
  if (!discordClient || !discordClient.isReady()) return;
  let detail = {};
  try { detail = JSON.parse(ev.detail || '{}'); } catch (e) { /* keep empty */ }
  const userId = String(ev.discord_user_id || detail.discord_user_id || '');
  if (!userId) return;
  try {
    const guild = await discordClient.guilds.fetch(DISCORD_GUILD_ID);
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) return;
    const verified = guild.roles.cache.find((r) => r.name === 'Verified');
    const apoth = guild.roles.cache.find((r) => r.name === 'Apothecary Access');
    if (ev.kind === 'discord_unlinked') {
      if (verified) await member.roles.remove(verified).catch(() => {});
      if (apoth) await member.roles.remove(apoth).catch(() => {});
    } else if (ev.kind === 'discord_sync' && apoth) {
      if (detail.apothecary_entitled) await member.roles.add(apoth).catch(() => {});
      else await member.roles.remove(apoth).catch(() => {});
    }
  } catch (e) { console.error('[habibi] Discord role sync failed:', e.message); }
}

const SITE_ENABLED = !!(BOT_API_KEY && SITE_ALERTS_CHAT_ID);
const SITE_POLL_MS = parseInt(process.env.HABIBI_SITE_POLL_MS || '30000', 10) || 30000;

const SITE_LINK_LINE = 'You can link your Habibi Labs site account from your account page at habibilabs.net — then your site orders show here too.';

// ---------- helpers ----------
function money(n) {
  const v = Number(n);
  if (!isFinite(v)) return '$0.00';
  return '$' + v.toFixed(2);
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function normUsername(u) {
  return String(u == null ? '' : u).trim().replace(/^@+/, '').toLowerCase();
}

function normEmail(e) {
  return String(e == null ? '' : e).trim().toLowerCase();
}

// Telegram addresses the General topic (thread 1) WITHOUT a thread
// id — sending with message_thread_id 1 fails "thread not found".
function topicOpts(topicId) {
  const n = Number(topicId);
  return Number.isFinite(n) && n > 1 ? { message_thread_id: n } : {};
}

// ---------- EZFormz data shapes (verified 2026-11-28) ----------
// Order status: pending / shipped / completed. Tracking lives in
// tracking_number (shipped_at is never set — ignore it). order_items
// is an OBJECT: {items, custom_fields, custom_field_labels, shipping,
// surcharges}. The buyer's Telegram username sits in
// order_items.custom_fields (__customer_social_telegram on the GB
// form); fall back to any custom field whose label mentions
// telegram/social/username.
function orderUsername(order) {
  const oi = (order && order.order_items) || {};
  const cf = oi.custom_fields || {};
  if (cf.__customer_social_telegram) return normUsername(cf.__customer_social_telegram);
  if (cf.__customer_social) return normUsername(cf.__customer_social);
  const labels = oi.custom_field_labels || {};
  for (const key of Object.keys(labels)) {
    const lab = String(labels[key] || '').toLowerCase();
    if ((lab.includes('telegram') || lab.includes('social') || lab.includes('username')) && cf[key]) {
      return normUsername(cf[key]);
    }
  }
  return '';
}

function orderEmail(order) {
  return normEmail(order && order.customer_email);
}

function orderItems(order) {
  const raw = (order && order.order_items && Array.isArray(order.order_items.items))
    ? order.order_items.items : [];
  return raw.map((it) => {
    // Verified live 2026-11-28: EZFormz line items use camelCase
    // productName + optionLabel (older snake_case keys kept as fallback).
    const base = String((it && (it.productName || it.name || it.product_name || it.title)) || 'Item');
    const opt = it && it.optionLabel ? String(it.optionLabel).trim() : '';
    return {
      name: opt ? `${base} (${opt})` : base,
      qty: Number(it && (it.quantity != null ? it.quantity : it.qty)) || 1,
    };
  });
}

function orderTotal(order) {
  const t = order && order.total;
  if (typeof t === 'number') return t;
  if (t && typeof t === 'object') {
    const v = t.total != null ? t.total : (t.amount != null ? t.amount : t.grand_total);
    return typeof v === 'number' ? v : null;
  }
  if (typeof t === 'string' && t.trim() !== '' && isFinite(Number(t))) return Number(t);
  return null;
}

function matchOrdersByUsername(orders, username) {
  const u = normUsername(username);
  if (!u) return [];
  return (orders || []).filter((o) => orderUsername(o) === u);
}

function matchOrdersByEmail(orders, email) {
  const e = normEmail(email);
  if (!e || !e.includes('@')) return [];
  return (orders || []).filter((o) => orderEmail(o) === e);
}

// Numbers-only counts for the public board. "Shipped" folds in
// completed (a completed order was shipped). Everything else counts
// as pending.
function countOrders(orders) {
  let shipped = 0;
  let pending = 0;
  for (const o of orders || []) {
    if (o && (o.status === 'shipped' || o.status === 'completed')) shipped += 1;
    else pending += 1;
  }
  return { total: (orders || []).length, shipped, pending };
}

// Ops counts text: counts and a timestamp ONLY. No customer names,
// no emails, no product names — ever. Shown to ops in DM only
// (/gbstatus); counts never post in the group.
function boardText(counts, when) {
  const c = counts || { total: 0, shipped: 0, pending: 0 };
  const d = when instanceof Date ? when : new Date(when || Date.now());
  const stamp = d.toLocaleString('en-US', {
    timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }) + ' ET';
  return 'ARC November GB — Orders: ' + c.total +
    ' · Shipped: ' + c.shipped +
    ' · Pending: ' + c.pending +
    ' · Updated ' + stamp;
}

// /gbstatus answers ONLY in two DMs: the ops DM (OPS_CHAT_ID)
// and Ameir's DM (AMEIR_CHAT_ID when set, else his @USSLiberty702
// username on first contact). Everywhere else — any group, any
// other DM, approved members included — the bot stays silent:
// counts never leave those two DMs, and nothing else opens up
// for Ameir. Temporary: retires with the November group buy.
function gbStatusAllowed(msg, opsChatId, ameirChatId) {
  if (!msg || !msg.chat || !msg.from) return false;
  if (msg.chat.type !== 'private') return false;
  if (String(msg.chat.id) !== String(msg.from.id)) return false;
  if (opsChatId && String(msg.from.id) === String(opsChatId)) return true;
  if (ameirChatId) return String(msg.from.id) === String(ameirChatId);
  return normUsername(msg.from.username) === AMEIR_USERNAME;
}

// ---------- seeded form-less GB demo (seed-gb.json) ----------
// Kept in the repo, unwired: group buys run on the website now, so
// no command or callback reaches this code in the live bot.
function seedItem(seed, n) {
  return ((seed && seed.items) || []).find((i) => i.n === Number(n)) || null;
}

function seedBoardText(seed) {
  const lines = ['<b>' + esc(seed.title) + '</b>', ''];
  for (const i of seed.items || []) lines.push(i.n + '. ' + esc(i.name) + ' — ' + money(i.price));
  return lines.join('\n');
}

function seedButtons(seed) {
  return {
    inline_keyboard: [
      (seed.items || []).map((i) => ({ text: String(i.n), callback_data: 'gbpick:' + i.n })),
    ],
  };
}

// ---------- order text ----------
function orderStatusWord(o) {
  switch (o && o.status) {
    case 'shipped': return 'Shipped';
    case 'completed': return 'Completed';
    case 'pending': return 'Being prepared';
    default: return String((o && o.status) || 'Unknown');
  }
}

// The private reveal: a buyer's OWN order, WITH item names +
// tracking. Used only in DM with that buyer (or rerouted to ops
// while LIVE_DMS=off).
function formatOrderForBuyer(order) {
  const lines = [];
  const items = orderItems(order);
  if (items.length) {
    for (const it of items) lines.push('• ' + it.name + ' × ' + it.qty);
  } else {
    lines.push('• (items not listed)');
  }
  lines.push('Status: ' + orderStatusWord(order));
  if (order && order.tracking_number) lines.push('Tracking: ' + order.tracking_number);
  return lines.join('\n');
}

// Ops alert body for a new November GB order. Text only — payment
// proof files are never fetched or forwarded by this bot.
function summarizeOrderForOps(order) {
  const lines = ['Order ' + String((order && order.id) || '?')];
  for (const it of orderItems(order)) lines.push('• ' + it.name + ' × ' + it.qty);
  const t = orderTotal(order);
  if (t != null) lines.push('Total: ' + money(t));
  const nm = order && order.customer_name ? String(order.customer_name) : '';
  const em = order && order.customer_email ? String(order.customer_email) : '';
  if (nm || em) lines.push('Buyer: ' + [nm, em].filter(Boolean).join(' · '));
  lines.push('Status: ' + orderStatusWord(order));
  return lines.join('\n');
}

// ---------- bot copy ----------
const WELCOME = `Welcome to the Habibi Labs bot.

This bot is not a store. It links your Telegram to your Habibi
Labs account, checks your orders, and sends your order updates.

Commands:
/track — tracking and delivery updates for your orders
/orders — your orders and where each one stands

To connect: sign in at habibilabs.net, open your account page,
and tap Connect Telegram. That tap verifies you are a member of
the group and turns on full member access on your account.

Questions about an order? Open a support ticket from your account
page on the site.`;

const HELP = [
  '📖 <b>Help</b>',
  '',
  '<b>Commands</b>',
  '/track — your orders. In the group I point you to DM; in DM you see YOUR items, status and tracking. Nobody else\'s.',
  '/orders — your Habibi Labs website orders (DM only).',
  '/whereami — this chat + topic id (setup tool).',
  '',
  '<b>Linking your site account</b>',
  SITE_LINK_LINE,
  '',
  '<b>How tracking works</b>',
  'When tracking lands on your November GB order, I pick it up on the next poll and DM it to you — if you have started this bot and your order carries your Telegram username. Linked site orders work the same way.',
  '',
  '<b>Payments</b>',
  'This bot never takes payment, never shows a payment handle, and never asks for proof. Orders are logged; money is arranged person-to-person.',
].join('\n');

// ---------- Habibi Labs site: formatting + event planning ----------
function siteStatusWord(status) {
  switch (status) {
    case 'awaiting_proof': return 'Waiting for your payment proof';
    case 'pending_review': return 'Payment under review';
    case 'paid': return 'Paid';
    case 'packed': return 'Packed';
    case 'shipped': return 'Shipped';
    case 'delivered': return 'Delivered';
    case 'cancelled': return 'Cancelled';
    default: return String(status || 'Unknown');
  }
}

// A buyer's own site order, plain text (escaped by the caller like
// the EZFormz reveal). The bot shows code, status, warehouse and
// tracking — product names are not part of a site order here.
// Returns HTML-safe text (callers must NOT esc() it again).
// USA + UPS + 1Z tracking numbers link to UPS; all else plain.
function formatSiteOrderForBuyer(o) {
  const lines = [];
  lines.push(esc(String((o && o.code) || 'Order')) + ' — ' + esc(siteStatusWord(o && o.status)));
  lines.push('Warehouse: ' + (o && o.warehouse === 'usa' ? 'USA' : 'China') +
    (o && o.source === 'gb' ? ' · Group buy' : ''));
  if (o && o.total_cents != null) lines.push('Total: ' + money(Number(o.total_cents) / 100));
  if (o && o.tracking_number) {
    const tn = String(o.tracking_number).trim();
    const linkable = o.warehouse === 'usa' &&
      String(o.carrier || '').trim().toUpperCase() === 'UPS' && tn.startsWith('1Z');
    const shown = linkable
      ? '<a href="https://www.ups.com/track?tracknum=' + encodeURIComponent(tn) + '">' + esc(tn) + '</a>'
      : esc(tn);
    lines.push('Tracking: ' + shown + (o.carrier ? ' (' + esc(o.carrier) + ')' : ''));
  }
  return lines.join('\n');
}

function siteOrderUrl(code) {
  return SITE_API_BASE + '/ops/order?code=' + encodeURIComponent(code || '');
}

// The feed's ref_id: ticket id on support events, COA id on
// coa_added. Support events also carry the ticket id in detail
// ("Support ticket #<id>") as a fallback.
function eventRefId(ev) {
  const n = Number(ev && ev.ref_id);
  return Number.isInteger(n) && n > 0 ? n : null;
}
function supportTicketId(ev) {
  const ref = eventRefId(ev);
  if (ref) return ref;
  const m = String((ev && ev.detail) || '').match(/#(\d+)/);
  return m ? Number(m[1]) : null;
}
// The ticket's topic for the support card's triage line. Only the
// site's fixed topic names ever render — never ticket content.
const SUPPORT_TOPICS = ['Orders', 'Payment', 'Shipping', 'Product question', 'Group Buy Request', 'Account deletion', 'Other'];
function supportTopic(ev) {
  if (!ev) return null;
  const candidates = [ev.topic, ev.ticket_topic, ev.support_topic];
  const m = String(ev.detail || '').match(/Topic:\s*([A-Za-z ]+?)(?:[·|,\n]|$)/);
  if (m) candidates.push(m[1]);
  for (const c of candidates) {
    const t = String(c || '').trim();
    if (SUPPORT_TOPICS.includes(t)) return t;
  }
  return null;
}
function siteTicketUrl(id) {
  return SITE_API_BASE + '/ops/support?ticket=' + encodeURIComponent(id || '');
}
function siteCoaUrl(id) {
  return SITE_API_BASE + '/coa.html?coa=' + encodeURIComponent(id || '');
}

// Which topic a staff card lands in. COA cards land in the alerts
// topic (the COA topic post is planned separately).
function siteEventTopicId(ev, topics) {
  const t = topics || SITE_TOPICS;
  if (ev.kind === 'support_created' || ev.kind === 'support_customer_reply' || ev.kind === 'support_closed') return t.support;
  return t.orders;
}

const SITE_EVENT_TITLES = {
  order_placed: '🛒 <b>New Habibi Labs site order</b>',
  proof_uploaded: '🧾 <b>Payment proof uploaded</b>',
  payment_confirmed: '✅ <b>Payment confirmed</b>',
  packed: '📦 <b>Order packed</b>',
  shipped: '🚚 <b>Order shipped</b>',
  delivered: '📬 <b>Order delivered</b>',
  cancelled: '🚫 <b>Order cancelled</b>',
  pay_request_expired: '⌛ <b>Payment request expired</b>',
  support_reply: '🎫 <b>Support reply</b>',
};

// Staff alert for a site event. Order cards carry a View order
// button to the backend order page (on the planned action) — for
// a proof upload that page is where the proof lives; the bot
// NEVER fetches or forwards proof images from the site. A
// coa_added event is not an order: it announces the
// site's detail text, with no order lines and no buyer DM (the
// View COA button rides on the planned action). Support cards
// carry only the ticket id — the thread itself stays on the site.
function formatSiteEventAlert(ev) {
  if (ev.kind === 'coa_added') {
    return '🧪 <b>' + esc(ev.detail || 'New COA posted') + '</b>';
  }
  if (ev.kind === 'support_created' || ev.kind === 'support_customer_reply') {
    const id = supportTicketId(ev);
    const headline = ev.detail || ('Support ticket' + (id ? ' #' + id : ''));
    return esc(headline) + (ev.email ? '\nCustomer: ' + esc(ev.email) : '');
  }
  if (ev.kind === 'support_closed') {
    const id = supportTicketId(ev);
    return '🎫 <b>Ticket' + (id ? ' #' + id : '') + ' closed</b>' +
      (ev.email ? '\nCustomer: ' + esc(ev.email) : '');
  }
  const lines = [SITE_EVENT_TITLES[ev.kind] || '🔔 <b>Habibi Labs site update</b>'];
  if (ev.kind === 'pay_request_expired') {
    // No order exists yet — the request code is the reference.
    lines.push('Payment request: <b>' + esc(ev.order_code) + '</b>' + (ev.source === 'gb' ? ' · <b>Group buy</b>' : ''));
  } else {
    lines.push('Order: <b>' + esc(ev.order_code) + '</b>' + (ev.source === 'gb' ? ' · <b>Group buy</b>' : ''));
  }
  lines.push('Warehouse: ' + (ev.warehouse === 'usa' ? 'USA' : 'China'));
  if (ev.total_cents != null) lines.push('Total: ' + money(Number(ev.total_cents) / 100));
  if (ev.email) lines.push('Customer: ' + esc(ev.email));
  if (ev.kind === 'shipped') {
    if (ev.carrier) lines.push('Carrier: ' + esc(ev.carrier));
    if (ev.tracking_number) lines.push('Tracking: ' + esc(ev.tracking_number));
  }
  return lines.join('\n');
}

// Buyer DM text for the events a linked customer hears about, or
// null for the rest. Packed and delivered are customer-only (no
// staff card); a support reply nudges the ticket owner.
function siteBuyerDmText(ev) {
  if (!ev) return null;
  if (ev.kind === 'payment_confirmed') {
    return '✅ <b>Payment confirmed</b>\nYour Habibi Labs order <b>' + esc(ev.order_code) +
      '</b> is paid. We will message you when it ships.';
  }
  if (ev.kind === 'packed') {
    return '📦 <b>Order packed</b>\nYour Habibi Labs order <b>' + esc(ev.order_code) +
      '</b> is packed. We will message you when it ships.';
  }
  if (ev.kind === 'shipped') {
    let t = '🚚 <b>Your Habibi Labs order has shipped</b>\nOrder <b>' + esc(ev.order_code) + '</b>';
    if (ev.carrier) t += '\nCarrier: ' + esc(ev.carrier);
    if (ev.tracking_number) t += '\nTracking: ' + esc(ev.tracking_number);
    t += '\n\n🎥 When it arrives, please take a video opening the package — ' +
      'it helps us sort out any missing or broken product.';
    return t;
  }
  if (ev.kind === 'delivered') {
    return '📬 <b>Order delivered</b>\nYour Habibi Labs order <b>' + esc(ev.order_code) + '</b> was delivered.';
  }
  if (ev.kind === 'order_update') {
    // Staff-sent order update (update 18): code + message only,
    // no items/totals/prices. DM only, never a staff card.
    return 'Order update for order ' + esc(ev.order_code) + '.\n\n' + esc(ev.detail || '');
  }
  if (ev.kind === 'pay_nudge') {
    return 'Payment request ' + esc(ev.order_code) + ' is still waiting for its payment proof.\n\n' +
      'It stays open for about 30 more minutes. Upload your proof to finish, or it will expire ' +
      'and you can start again from your account.';
  }
  if (ev.kind === 'pay_request_expired') {
    return 'Payment request ' + esc(ev.order_code) + ' has expired, so no order was placed ' +
      'and nothing was charged.\n\nYou can start again any time from your account.';
  }
  if (ev.kind === 'support_reply') {
    const id = supportTicketId(ev);
    return '💬 <b>Support replied</b>\nWe replied to your support ticket' + (id ? ' #' + id : '') +
      '. See the full conversation in your account: ' + SITE_API_BASE + '/account.html#acctSupport';
  }
  return null;
}

// Staff cards post only for these order kinds (trim 2026-12-01):
// proof-first still holds (order_placed never gets a card), and
// packed/delivered are customer-only. Support and COA cards are
// planned separately below.
const STAFF_CARD_KINDS = new Set([
  'proof_uploaded', 'payment_confirmed', 'shipped', 'cancelled', 'pay_request_expired',
]);

// ---------- COA Cannon (one-time backfill show) ----------
// A burst of 3+ coa_added in one poll loads the cannon: first
// COA posts normally, the rest wait for 3 distinct member taps
// (or 30 minutes), then land in volleys. Singles post normally.
const CANNON_BURST_MIN = 3;
const CANNON_TAPS_NEEDED = 3;
const CANNON_AUTO_FIRE_MS = 30 * 60 * 1000;
const CANNON_BREATHERS = ['Take cover…', 'Reloading…', 'Incoming…'];
function cannonText(remaining, taps) {
  const stage = taps >= 2 ? 'Sparking…' : taps >= 1 ? 'Fuse lit…' : null;
  return '💣 <b>The COA Cannon is loaded.</b>\n' +
    remaining + ' more lab reports in the barrel. Three members tap to light the fuse.' +
    (stage ? '\n' + stage : '');
}
function cannonButton(taps) {
  return { text: '🔥 Light it (' + taps + '/' + CANNON_TAPS_NEEDED + ')', callback_data: 'coa_cannon_light' };
}
function volleyChunks(items) {
  const chunks = [];
  let rest = items.slice();
  while (rest.length) {
    const volleysLeft = Math.ceil(rest.length / 4);
    const size = Math.ceil(rest.length / volleysLeft);
    chunks.push(rest.slice(0, size));
    rest = rest.slice(size);
  }
  return chunks;
}

// Pure plan for one event. Room actions carry their topic and an
// optional button; the runtime just executes the plan. Buyer DMs
// go out when the buyer is Telegram linked — rerouted to ops
// while LIVE_DMS is off, exactly like the EZFormz tracking DMs.
// Member announcement text for the main group. The site detail
// already names the round/item (and close date / warehouse).
function formatMemberAnnouncement(ev) {
  if (ev.kind === 'coa_added') return formatSiteEventAlert(ev);
  if (ev.kind === 'gb_round_live') {
    return '🔥 <b>' + esc(ev.detail || 'Group buy now open') + '</b>';
  }
  if (ev.kind === 'product_added') {
    return '🆕 <b>' + esc(ev.detail || 'Now in stock') + '</b>';
  }
  if (ev.kind === 'apothecary_added') return formatApothecaryBatch([ev.detail]);
  if (STOCK_KINDS.has(ev.kind)) return formatStockLine(ev);
  return null;
}

// Apothecary drops: name only, no price/button/link. Events
// arriving within ~2 minutes batch into one post (runtime queue).
const APOTHECARY_BATCH_MS = 2 * 60 * 1000;
function formatApothecaryBatch(names) {
  const list = (names || []).map((n) => String(n || '').trim()).filter(Boolean);
  return 'New in the Apothecary:\n' + list.map(esc).join('\n');
}

// Stock alerts (update 20): Announcements topic, batched ~2 min,
// no prices/counts/links. detail is JSON item identity.
const STOCK_KINDS = new Set(['stock_low', 'stock_out', 'stock_back']);
function formatStockLine(ev) {
  let d = {};
  try { d = JSON.parse(ev.detail || '{}'); } catch (e) { d = {}; }
  const name = String(d.name || '').trim();
  const strength = String(d.strength || '').trim();
  const wh = (d.warehouse || ev.warehouse) === 'usa' ? 'USA warehouse' : 'China warehouse';
  const item = esc(name + (strength ? ' ' + strength : '')) + ' (' + wh + ')';
  if (ev.kind === 'stock_low') return 'Low stock: ' + item + '. 4 or fewer left.';
  if (ev.kind === 'stock_out') return 'Sold out: ' + item + '.';
  return 'Back in stock: ' + item + '.';
}

// Stock routing (Ryan Dec 18): USA -> USA Warehouse Updates,
// China -> China topic (falls back to announce topic until set).
function stockWarehouse(ev) {
  let d = {};
  try { d = JSON.parse(ev.detail || '{}'); } catch (e) { d = {}; }
  return d.warehouse || ev.warehouse || 'usa';
}
const APOTHECARY_SECTIONS = new Set(['pharma', 'oils', 'usa-aminos']);
function stockSection(ev) {
  let d = {};
  try { d = JSON.parse(ev.detail || '{}'); } catch (e) { d = {}; }
  return String(d.section || '').toLowerCase();
}
function stockTopicId(ev, memberTopics) {
  const m = memberTopics || MEMBER_TOPICS;
  if (APOTHECARY_SECTIONS.has(stockSection(ev))) return m.store;
  return stockWarehouse(ev) === 'china' && m.china ? m.china : m.announce;
}
function stockDiscordChannelId(ev) {
  return APOTHECARY_SECTIONS.has(stockSection(ev))
    ? DISCORD_CHANNELS.apothecary : DISCORD_CHANNELS.newInStock;
}

function planSiteEventActions(ev, liveDms, topics, memberTopics) {
  if (!ev || !ev.kind) return [];
  const t = topics || SITE_TOPICS;
  const m = memberTopics || MEMBER_TOPICS;
  const actions = [];
  if (ev.kind === 'coa_added') {
    const ref = eventRefId(ev);
    actions.push({
      to: 'member', topicId: m.coa, text: formatMemberAnnouncement(ev),
      button: ref ? { text: 'View COA', url: siteCoaUrl(ref) } : null,
    });
    return actions;
  }
  if (ev.kind === 'gb_round_live') {
    actions.push({
      to: 'member', topicId: m.groupBuy, text: formatMemberAnnouncement(ev),
      button: { text: 'Group buy', url: SITE_API_BASE + '/group-buy' },
    });
    return actions;
  }
  if (ev.kind === 'product_added') {
    actions.push({
      to: 'member', topicId: m.store, text: formatMemberAnnouncement(ev),
      button: { text: 'Shop', url: SITE_API_BASE },
    });
    return actions;
  }
  if (ev.kind === 'apothecary_added') {
    actions.push({ to: 'member', topicId: m.store, text: formatMemberAnnouncement(ev), button: null });
    return actions;
  }
  if (STOCK_KINDS.has(ev.kind)) {
    actions.push({ to: 'member', topicId: stockTopicId(ev, m), text: formatMemberAnnouncement(ev), button: null });
    return actions;
  }
  if (ev.kind === 'support_created' || ev.kind === 'support_customer_reply' || ev.kind === 'support_closed') {
    const id = supportTicketId(ev);
    actions.push({
      to: 'room', topicId: t.support, text: formatSiteEventAlert(ev),
      button: id ? { text: 'View ticket', url: siteTicketUrl(id) } : null,
    });
  } else if (STAFF_CARD_KINDS.has(ev.kind)) {
    actions.push({
      to: 'room', topicId: siteEventTopicId(ev, t), text: formatSiteEventAlert(ev),
      // The expired-request card has no order page, so no button.
      button: ev.kind === 'pay_request_expired' ? null : { text: 'View order', url: siteOrderUrl(ev.order_code) },
    });
  }
  const dm = siteBuyerDmText(ev);
  if (dm && !ev.tg_user_id && !ev.discord_user_id) {
    console.error('[habibi] buyer DM skipped, no tg_user_id:', ev.kind, ev.order_code || '');
  }
  if (dm && !ev.tg_user_id && ev.discord_user_id && liveDms) {
    actions.push({ to: 'buyer', chatId: null, discordUserId: ev.discord_user_id, text: dm, button: null });
  }
  if (dm && ev.tg_user_id) {
    const button = ev.kind === 'order_update'
      ? { text: 'Questions about this order?',
          url: SITE_API_BASE + '/account.html?order_question=' +
            encodeURIComponent(ev.order_code || '') + '#acctSupport' }
      : ev.kind === 'pay_nudge'
        ? { text: 'Continue payment', url: SITE_API_BASE + '/account.html#acctOrders' }
        : ev.kind === 'pay_request_expired'
          ? { text: 'Start again', url: SITE_API_BASE + '/account.html#acctOrders' }
          : null;
    if (liveDms) actions.push({ to: 'buyer', chatId: ev.tg_user_id, discordUserId: ev.discord_user_id || null, text: dm, button });
    else actions.push({ to: 'ops', text: 'WOULD DM @' + (ev.tg_username || ev.tg_user_id) + ':\n' + dm });
  }
  return actions;
}

const NEW_ANNOUNCE_KINDS = new Set(['gb_round_live', 'product_added']);

// Deploy-overlap guards (2026-12-08): two instances polling one
// token double-sent everything. (1) An instance that keeps
// hitting 409 Conflict stands down and exits — Render restarts
// the survivor as the only sender. (2) Events older than 15
// minutes never post, whatever the cursor says, so a fresh
// instance cannot replay hours-old announcements.
const STALE_EVENT_MS = 15 * 60 * 1000;
function eventAgeMs(ev, now) {
  const raw = String((ev && ev.created_at) || '').trim();
  if (!raw) return null;
  const t = Date.parse(raw.replace(' ', 'T') + (raw.endsWith('Z') ? '' : 'Z'));
  return isNaN(t) ? null : (now || Date.now()) - t;
}
function isStaleEvent(ev, now) {
  const age = eventAgeMs(ev, now);
  return age !== null && age > STALE_EVENT_MS;
}
function shouldStandDown(conflictTimes, now) {
  const t = now || Date.now();
  return conflictTimes.filter((x) => t - x < 2 * 60 * 1000).length >= 3;
}

// Cursor bookkeeping for the site event feed. On the FIRST ever
// poll the cursor baselines to the newest event and nothing is
// returned for alerting (boots never spam); after that, events
// newer than the cursor are returned oldest-first and the cursor
// advances past them.
function advanceSiteCursor(store, events) {
  const list = Array.isArray(events) ? events : [];
  if (!store.siteBaselined) {
    let cursor = Number(store.siteEventCursor) || 0;
    for (const ev of list) cursor = Math.max(cursor, Number(ev && ev.id) || 0);
    store.siteEventCursor = cursor;
    store.siteBaselined = true;
    return [];
  }
  const cursor = Number(store.siteEventCursor) || 0;
  let fresh = list.filter((ev) => (Number(ev && ev.id) || 0) > cursor);
  for (const ev of fresh) store.siteEventCursor = Number(ev.id);
  // Backlog guard: on first sight of a new announcement kind,
  // baseline it — queued events are not announced; only later
  // ones are.
  if (!store.announceKindsSeen || typeof store.announceKindsSeen !== 'object') {
    store.announceKindsSeen = {};
  }
  const firstSight = new Set();
  for (const ev of fresh) {
    if (NEW_ANNOUNCE_KINDS.has(ev.kind) && !store.announceKindsSeen[ev.kind]) {
      firstSight.add(ev.kind);
    }
  }
  if (firstSight.size) {
    fresh = fresh.filter((ev) => !firstSight.has(ev.kind));
    for (const kind of firstSight) store.announceKindsSeen[kind] = true;
  }
  return fresh;
}

// ---------- Habibi Labs site API client ----------
// Thin fetch wrapper carrying the shared bot key. fetchImpl is
// injectable so tests can run it against a stub site server.
function createSiteClient(opts) {
  const o = opts || {};
  const base = String(o.base || SITE_API_BASE).replace(/\/+$/, '');
  const key = o.key != null ? String(o.key) : BOT_API_KEY;
  const doFetch = o.fetchImpl || fetch;
  async function call(method, pathname, body) {
    const headers = { Accept: 'application/json', 'X-Bot-Key': key };
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await doFetch(base + pathname, init);
    let json = null;
    try { json = await res.json(); } catch (e) { /* non-JSON error page */ }
    if (!res.ok) {
      const err = new Error('Site HTTP ' + res.status + ' on ' + method + ' ' + pathname);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }
  return {
    getEvents: (since) => call('GET', '/api/bot/events?since=' + encodeURIComponent(since || 0)),
    link: (code, tgUserId, tgUsername, groupMember) => call('POST', '/api/bot/link', {
      code, tg_user_id: tgUserId, tg_username: tgUsername || '', group_member: groupMember === true,
    }),
    ordersFor: (tgUserId) => call('GET', '/api/bot/orders?tg_user_id=' + encodeURIComponent(tgUserId)),
    ordersForDiscord: (discordUserId) => call('GET', '/api/bot/orders?discord_user_id=' + encodeURIComponent(discordUserId)),
    discordLink: (code, discordUserId, discordUsername) => call('POST', '/api/bot/discord/link', {
      code, discord_user_id: discordUserId, discord_username: discordUsername || '',
    }),
  };
}

// ---------- storage ----------
function defaultStore() {
  return {
    gbOrders: {},        // orderId -> {status, tracking, username} baseline + diff for the GB form
    gbBaselined: false,  // true once the first GB poll baselined existing orders
    gbCounts: null,      // last GB counts {total, shipped, pending} (ops only)
    buyerChats: {},      // normalized username -> telegram chat id (buyers who started the bot)
    siteEventCursor: null, // newest Habibi site event id already handled
    siteBaselined: false,  // true once the first site poll baselined the cursor
    announceKindsSeen: {}, // new announcement kinds already baselined (backlog guard)
    cannon: null,         // loaded COA Cannon {queue,taps,messageId,total,loadedAt} or null
    sentEventIds: [],     // site event ids already sent (dedupe, capped)
  };
}

function loadStore() {
  try {
    const d = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (d && typeof d === 'object') {
      const s = Object.assign(defaultStore(), d);
      if (!s.gbOrders || typeof s.gbOrders !== 'object') s.gbOrders = {};
      if (!s.buyerChats || typeof s.buyerChats !== 'object') s.buyerChats = {};
      if (s.gbCounts !== null && typeof s.gbCounts !== 'object') s.gbCounts = null;
      s.gbBaselined = !!s.gbBaselined;
      s.siteBaselined = !!s.siteBaselined;
      if (!s.announceKindsSeen || typeof s.announceKindsSeen !== 'object') s.announceKindsSeen = {};
      if (s.cannon !== null && typeof s.cannon !== 'object') s.cannon = null;
      if (!Array.isArray(s.sentEventIds)) s.sentEventIds = [];
      if (s.siteEventCursor !== null && typeof s.siteEventCursor !== 'number') s.siteEventCursor = null;
      return s;
    }
  } catch (e) { /* first run */ }
  return defaultStore();
}

function saveStore(store) {
  const tmp = STORE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, STORE_FILE);
}

// ---------- EZFormz client (read-only) ----------
const EZ_BASE = 'https://ezformz.net/api/v1';
// Cloudflare in front of ezformz.net rejects the default Node fetch
// user-agent with HTTP 403 (Error 1010). A browser user-agent is
// REQUIRED on every request — verified 2026-11-28, do not remove.
const EZ_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function ezGet(pathname) {
  const headers = { Accept: 'application/json', 'User-Agent': EZ_UA };
  headers.Authorization = 'Bearer ' + EZ_KEY;
  const res = await fetch(EZ_BASE + pathname, { method: 'GET', headers });
  if (!res.ok) throw new Error('EZFormz HTTP ' + res.status + ' on GET ' + pathname);
  return res.json();
}

// Orders paginate by page: {data, pagination:{total, page,
// per_page:20, has_more}}. Fetch every page.
async function ezAllOrders(formId) { return []; // EZFormz retired Dec 19, 2026 (Ryan: dead)
  // eslint-disable-next-line no-unreachable
  if (false) {
  const all = [];
  let page = 1;
  for (;;) {
    const body = await ezGet('/orders?form_id=' + encodeURIComponent(formId) + '&page=' + page);
    const rows = body && Array.isArray(body.data) ? body.data : [];
    for (const r of rows) all.push(r);
    const pag = (body && body.pagination) || {};
    if (!pag.has_more || rows.length === 0 || page >= 50) break;
    page += 1;
  }
  return all;
  }
}

// Link-code group safety (GLP link-fix pattern, checked here
// 2026-11-30): a link code is only ever redeemed in DM. A code
// posted in the group is deleted and bounced to DM — anyone
// watching could otherwise grab an unspent code and attach their
// Telegram to that customer's order updates.
function startPayloadAction(privateChat, arg, siteEnabled) {
  if (privateChat) {
    if (arg === 'track') return 'track';
    if (arg && siteEnabled) return 'redeem';
    return 'welcome';
  }
  if (arg === 'track') return 'point_track';
  if (arg) return 'delete_and_point';
  return 'welcome';
}
function linkCommandAction(privateChat, arg, siteEnabled) {
  if (privateChat) {
    if (arg && siteEnabled) return 'redeem';
    return 'point_dm';
  }
  return arg ? 'delete_and_point' : 'point';
}

// Link grant membership check: every in-group status counts —
// member, administrator, creator, and a restricted member who is
// still in the group (is_member). Left/kicked do not.
function isGroupMember(member) {
  if (!member) return false;
  if (member.status === 'creator' || member.status === 'administrator' || member.status === 'member') return true;
  if (member.status === 'restricted') return member.is_member === true;
  return false;
}
async function checkGroupMembership(fetchMember, chatId, userId) {
  try {
    const member = await fetchMember(chatId, userId);
    return {
      inGroup: isGroupMember(member),
      status: member && member.status ? String(member.status) : '',
      error: null,
    };
  } catch (e) {
    return { inGroup: false, status: '', error: e && e.message ? e.message : String(e) };
  }
}

module.exports = {
  SEED_GB, money, esc, normUsername, normEmail, topicOpts,
  orderUsername, orderEmail, orderItems, orderTotal,
  matchOrdersByUsername, matchOrdersByEmail, countOrders, boardText,
  seedItem, seedBoardText, seedButtons,
  orderStatusWord, formatOrderForBuyer, summarizeOrderForOps,
  defaultStore, loadStore, saveStore,
  LIVE_DMS, GB_FORM_ID,
  SITE_ENABLED, SITE_API_BASE, SITE_ALERTS_CHAT_ID, SITE_ALERTS_TOPIC_ID, SITE_GROUP_ID,
  SITE_TOPICS, MEMBER_TOPICS, STAFF_CARD_KINDS,
  siteStatusWord, formatSiteOrderForBuyer, siteOrderUrl,
  eventRefId, supportTicketId, supportTopic, siteTicketUrl, siteCoaUrl, siteEventTopicId,
  gbStatusAllowed,
  formatSiteEventAlert, formatMemberAnnouncement, siteBuyerDmText, planSiteEventActions, advanceSiteCursor,
  cannonText, cannonButton, formatApothecaryBatch, APOTHECARY_BATCH_MS, formatStockLine, STOCK_KINDS, stockTopicId, discordChannelForAction, discordText, DISCORD_CHANNELS, volleyChunks, CANNON_BREATHERS,
  isStaleEvent, shouldStandDown,
  createSiteClient, SITE_LINK_LINE, WELCOME,
  startPayloadAction, linkCommandAction, isGroupMember, checkGroupMembership,
  mountHabibiBot: () => main(),
};

if (require.main === module) {
  main();
}

function main() {
  if (!TOKEN || TOKEN === PLACEHOLDER) {
    console.error('[habibi] HABIBI_TG_BOT_TOKEN is not set, Habibi bot inert.');
    return false;
  }
  if (!EZ_KEY || EZ_KEY === PLACEHOLDER) {
    console.error('[habibi] WARNING: HABIBI_EZFORMZ_API_KEY is not set. GB polling and /track will fail.');
  }
  if (!OPS_CHAT_ID || OPS_CHAT_ID === PLACEHOLDER || !/^-?\d+$/.test(OPS_CHAT_ID)) {
    console.error('[habibi] WARNING: HABIBI_OPS_CHAT_ID is not a numeric chat id. Ops alerts will only be logged.');
  }
  if (LIVE_DMS) {
    console.error('[habibi] *** LIVE_DMS=on — the bot WILL DM real buyers directly. ***');
  } else {
    console.error('[habibi] LIVE_DMS off — buyer DMs are rerouted to ops.');
  }
  startDiscordMirror();
  startBot();
}

function startBot() {
  const bot = new TelegramBot(TOKEN, { polling: true });
  const sessions = new Map(); // chatId -> {flow, lastActive}
  let botUsername = 'HabibiLabsBot';
  bot.getMe()
    .then((me) => { if (me && me.username) botUsername = me.username; })
    .catch(() => { /* known username stays for DM links */ });

  bot.setMyCommands([
    { command: 'start', description: 'Start + what this bot does' },
    { command: 'help', description: 'Help and command list' },
    { command: 'track', description: 'Your orders + tracking (private, in DM)' },
    { command: 'orders', description: 'Your website orders' },
    { command: 'whereami', description: 'Show this chat + topic id (setup)' },
  ]).catch(() => {});

  console.error('[habibi] bot started (polling)');
  if (SITE_ENABLED) {
    console.error('[habibi] Habibi Labs site integration ON — order alerts go to chat ' + SITE_ALERTS_CHAT_ID + '.');
  } else {
    console.error('[habibi] Habibi Labs site integration off (BOT_API_KEY / SITE_ALERTS_CHAT_ID unset).');
  }

  // ---------- small send helpers ----------
  function isPrivate(msg) { return !!(msg.chat && msg.chat.type === 'private'); }
  function isOps(msg) {
    return !!(msg && msg.from && String(msg.from.id) === String(OPS_CHAT_ID));
  }
  function say(chatId, text, extra) {
    return bot.sendMessage(chatId, text, Object.assign({ parse_mode: 'HTML' }, extra || {}))
      .catch((e) => { console.error('[habibi] send failed:', e.message); });
  }
  function reply(msg, text, extra) {
    const opts = Object.assign({ parse_mode: 'HTML' }, extra || {});
    if (msg.message_thread_id) opts.message_thread_id = msg.message_thread_id;
    return bot.sendMessage(msg.chat.id, text, opts)
      .catch((e) => { console.error('[habibi] reply failed:', e.message); });
  }
  async function opsAlert(text) {
    if (OPS_CHAT_ID && /^-?\d+$/.test(OPS_CHAT_ID)) {
      try { await bot.sendMessage(OPS_CHAT_ID, text, { parse_mode: 'HTML' }); return; }
      catch (e) { console.error('[habibi] ops alert failed:', e.message); }
    }
    console.log('[habibi][ops] ' + text);
  }
  // Remember the DM chat id of any buyer who starts the bot, keyed
  // by username — that is the only way to DM them later (Telegram
  // needs a chat id, a username alone is not enough).
  function rememberBuyer(msg) {
    if (!isPrivate(msg) || !msg.from || !msg.from.username) return;
    const store = loadStore();
    const key = normUsername(msg.from.username);
    if (key && store.buyerChats[key] !== msg.chat.id) {
      store.buyerChats[key] = msg.chat.id;
      saveStore(store);
    }
  }
  // Best-effort delete (needs the bot's delete permission in the
  // group; a failure just leaves the message, never an error).
  function deleteMsg(msg) {
    return bot.deleteMessage(msg.chat.id, msg.message_id).catch(() => {});
  }
  const LINK_GROUP_POINTER = '🔒 Linking happens in a private chat with me — use the Connect Telegram button on your habibilabs.net account page. Never post a link code in the group.';
  // Group reply that bounces a private lookup to DM.
  function dmBounce(msg, text, startPayload) {
    if (!botUsername) return reply(msg, text);
    const link = 'https://t.me/' + botUsername + (startPayload ? '?start=' + startPayload : '');
    return reply(msg, text, {
      reply_markup: { inline_keyboard: [[{ text: 'Open the bot →', url: link }]] },
    });
  }

  // ---------- sessions ----------
  const SESSION_TTL = 30 * 60 * 1000;
  function getSession(chatId) {
    const s = sessions.get(chatId);
    if (!s) return null;
    if (s.lastActive && Date.now() - s.lastActive > SESSION_TTL) {
      sessions.delete(chatId);
      return null;
    }
    return s;
  }
  function setSession(chatId, s) { s.lastActive = Date.now(); sessions.set(chatId, s); }
  function clearSession(chatId) { sessions.delete(chatId); }

  // ---------- buyer tracking DM (rerouted while LIVE_DMS=off) ----------
  async function sendBuyerTracking(order) {
    const uname = orderUsername(order);
    const text = '📦 <b>Your ARC November GB order has shipped</b>\n' + esc(formatOrderForBuyer(order));
    if (LIVE_DMS) {
      const store = loadStore();
      const chatId = uname ? store.buyerChats[uname] : null;
      if (chatId) {
        try { await bot.sendMessage(chatId, text, { parse_mode: 'HTML' }); return; }
        catch (e) { console.error('[habibi] buyer tracking DM failed:', e.message); }
      }
      await opsAlert('WOULD DM @' + (uname || '(no username on order)') +
        ' (buyer has not started the bot, so no chat id is known):\n' + text);
      return;
    }
    await opsAlert('WOULD DM @' + (uname || '(no username on order)') + ':\n' + text);
  }

  // ---------- EZFormz poller (November GB only) ----------
  let pollRunning = false;
  async function pollOnce() {
    if (pollRunning) return;
    pollRunning = true;
    try {
      // REAL customer orders, read-only. First sight of an order
      // only baselines it (no alerts, no DMs), so a fresh deploy or
      // a wiped store never spams anyone about old orders. Counts
      // are kept for ops (/gbstatus) and never post in the group.
      const orders = await ezAllOrders(GB_FORM_ID);
      const store = loadStore();
      const firstEver = !store.gbBaselined;
      for (const o of orders) {
        if (!o || !o.id) continue;
        const prev = store.gbOrders[o.id];
        const rec = { status: o.status || '', tracking: o.tracking_number || '', username: orderUsername(o) };
        if (!prev) {
          store.gbOrders[o.id] = rec;
          if (!firstEver) {
            await opsAlert('📦 <b>New ARC November GB order</b>\n' + esc(summarizeOrderForOps(o)));
          }
          continue;
        }
        const gainedTracking = !!rec.tracking && rec.tracking !== prev.tracking;
        const flippedShipped = o.status === 'shipped' && prev.status !== 'shipped';
        store.gbOrders[o.id] = rec;
        if (gainedTracking || flippedShipped) await sendBuyerTracking(o);
      }
      store.gbCounts = countOrders(orders);
      store.gbBaselined = true;
      saveStore(store);
    } catch (e) { console.error('[habibi] GB form poll failed:', e.message); }
    finally { pollRunning = false; }
  }

  // ---------- Habibi Labs site poller ----------
  // Fetch events newer than the stored cursor, act on each,
  // advance. The FIRST ever poll only baselines the cursor
  // (advanceSiteCursor returns nothing), so a fresh deploy or
  // wiped store never replays old alerts.
  const siteClient = createSiteClient({});
  let sitePollRunning = false;

  async function executeSiteActions(actions) {
    for (const a of actions) {
      if (a.to === 'room' || a.to === 'member') {
        try {
          const opts = Object.assign({ parse_mode: 'HTML' },
            topicOpts(a.topicId != null ? a.topicId : SITE_ALERTS_TOPIC_ID));
          if (a.button) {
            opts.reply_markup = { inline_keyboard: [[{ text: a.button.text, url: a.button.url }]] };
          }
          const chatId = a.to === 'member' ? SITE_GROUP_ID : SITE_ALERTS_CHAT_ID;
          await bot.sendMessage(chatId, a.text, opts);
          await mirrorToDiscord(a);
        } catch (e) { console.error('[habibi] site room alert failed:', e.message); }
      } else if (a.to === 'buyer') {
        if (a.chatId) {
          try {
            const opts = { parse_mode: 'HTML' };
            if (a.button) opts.reply_markup = { inline_keyboard: [[{ text: a.button.text, url: a.button.url }]] };
            await bot.sendMessage(a.chatId, a.text, opts);
          } catch (e) {
            console.error('[habibi] site buyer DM failed:', e.message);
            await opsAlert('Site buyer DM could not be delivered:\n' + a.text);
          }
        }
        if (a.discordUserId) await discordDm(a);
      } else if (a.to === 'ops') {
        await opsAlert(a.text);
      }
    }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let cannonFiring = false;

  async function loadCannon(queue, total) {
    const store = loadStore();
    if (store.cannon && Array.isArray(store.cannon.queue)) {
      store.cannon.queue.push(...queue);
      store.cannon.total += total;
      saveStore(store);
      return;
    }
    store.cannon = {
      queue: queue.map((ev) => ({ detail: ev.detail || '', ref_id: ev.ref_id || null })),
      taps: [], messageId: null, total, loadedAt: Date.now(),
    };
    saveStore(store);
    try {
      const opts = Object.assign({ parse_mode: 'HTML' }, topicOpts(MEMBER_COA_TOPIC_ID));
      opts.reply_markup = { inline_keyboard: [[cannonButton(0)]] };
      const sent = await bot.sendMessage(SITE_GROUP_ID, cannonText(queue.length, 0), opts);
      const s2 = loadStore();
      if (s2.cannon) { s2.cannon.messageId = sent.message_id; saveStore(s2); }
    } catch (e) { console.error('[habibi] cannon load failed:', e.message); }
  }

  async function maybeAutoFireCannon() {
    const store = loadStore();
    if (!store.cannon) return;
    const age = Date.now() - (store.cannon.loadedAt || 0);
    if (age > CANNON_AUTO_FIRE_MS + 15 * 60 * 1000) {
      // Stale cannon from an old instance: never replay it.
      store.cannon = null;
      saveStore(store);
      return;
    }
    if (age >= CANNON_AUTO_FIRE_MS) await fireCannon();
  }

  async function fireCannon() {
    if (cannonFiring) return;
    const store = loadStore();
    const cannon = store.cannon;
    if (!cannon || !Array.isArray(cannon.queue)) return;
    cannonFiring = true;
    store.cannon = null;
    saveStore(store);
    const topic = topicOpts(MEMBER_COA_TOPIC_ID);
    try {
      if (cannon.messageId) {
        await bot.editMessageText('FIRE IN THE HOLE 💥', {
          chat_id: SITE_GROUP_ID, message_id: cannon.messageId,
        }).catch(() => {});
      }
      await bot.sendDice(SITE_GROUP_ID, Object.assign({ emoji: '🎯' }, topic)).catch(() => {});
      const chunks = volleyChunks(cannon.queue);
      for (let i = 0; i < chunks.length; i++) {
        if (i > 0) {
          await bot.sendMessage(SITE_GROUP_ID, CANNON_BREATHERS[(i - 1) % CANNON_BREATHERS.length], topic).catch(() => {});
          await sleep(3000);
          if (i === chunks.length - 1) {
            await bot.sendDice(SITE_GROUP_ID, Object.assign({ emoji: '🎯' }, topic)).catch(() => {});
          }
        }
        for (const item of chunks[i]) {
          await executeSiteActions(planSiteEventActions(
            { kind: 'coa_added', detail: item.detail, ref_id: item.ref_id }, LIVE_DMS));
          await sleep(1000);
        }
      }
      const opts = Object.assign({ parse_mode: 'HTML' }, topic);
      opts.reply_markup = { inline_keyboard: [[{ text: 'COA library', url: SITE_API_BASE + '/coa.html' }]] };
      await bot.sendMessage(SITE_GROUP_ID,
        '🎯 <b>All ' + cannon.total + ' on target. Every report is in the library.</b>', opts);
    } catch (e) { console.error('[habibi] cannon fire failed:', e.message); }
    finally { cannonFiring = false; }
  }

  bot.on('callback_query', async (q) => {
    try {
      if (q && q.data === 'gb_email_lookup') {
        await bot.answerCallbackQuery(q.id).catch(() => {});
        const chat = q.message && q.message.chat;
        if (!chat || chat.type !== 'private') return;
        setSession(chat.id, { flow: 'track_email' });
        await say(chat.id, 'What email did you order the group buy with? Reply here and I will look it up — or /cancel.');
        return;
      }
      if (!q || q.data !== 'coa_cannon_light') return;
      const store = loadStore();
      const cannon = store.cannon;
      if (!cannon) { await bot.answerCallbackQuery(q.id).catch(() => {}); return; }
      const uid = q.from && q.from.id;
      if (uid && !cannon.taps.includes(uid)) cannon.taps.push(uid);
      saveStore(store);
      await bot.answerCallbackQuery(q.id).catch(() => {});
      if (cannon.taps.length >= CANNON_TAPS_NEEDED) { await fireCannon(); return; }
      if (cannon.messageId) {
        await bot.editMessageText(cannonText(cannon.queue.length, cannon.taps.length), {
          chat_id: SITE_GROUP_ID, message_id: cannon.messageId, parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[cannonButton(cannon.taps.length)]] },
        }).catch(() => {});
      }
    } catch (e) { console.error('[habibi] cannon tap failed:', e.message); }
  });

  async function maybeFlushApothecary() {
    const store = loadStore();
    const q = store.apothecaryQueue;
    if (!q || !q.names || !q.names.length || Date.now() < (q.dueAt || 0)) return;
    store.apothecaryQueue = { names: [] };
    saveStore(store);
    await executeSiteActions([{ to: 'member', topicId: MEMBER_TOPICS.store,
      text: formatApothecaryBatch(q.names), button: null }]);
  }

  async function maybeFlushStock() {
    const store = loadStore();
    const q = store.stockQueue;
    if (!q || !q.lines || !q.lines.length || Date.now() < (q.dueAt || 0)) return;
    store.stockQueue = { lines: [] };
    saveStore(store);
    const byTopic = {};
    for (const l of q.lines) {
      const item = typeof l === 'string' ? { topicId: MEMBER_TOPICS.announce, text: l } : l;
      const key = item.topicId + '|' + (item.discordChannelId || DISCORD_CHANNELS.newInStock);
      (byTopic[key] = byTopic[key] || { topicId: item.topicId,
        discordChannelId: item.discordChannelId || DISCORD_CHANNELS.newInStock,
        texts: [] }).texts.push(item.text);
    }
    for (const g of Object.values(byTopic)) {
      await executeSiteActions([{ to: 'member', topicId: g.topicId,
        discordChannelId: g.discordChannelId,
        text: g.texts.join('\n'), button: null }]);
    }
  }

  async function pollSiteOnce() {
    if (!SITE_ENABLED || sitePollRunning) return;
    sitePollRunning = true;
    try {
      const store = loadStore();
      let since = store.siteBaselined ? (Number(store.siteEventCursor) || 0) : 0;
      let freshAll = [];
      // Page through a full backlog on the baseline poll so the
      // cursor lands on the true newest event (the API caps a page
      // at 100); a baselined poll needs exactly one page.
      for (let page = 0; page < 20; page++) {
        const body = await siteClient.getEvents(since);
        const events = (body && Array.isArray(body.events)) ? body.events : [];
        const wasBaselined = !!store.siteBaselined;
        const fresh = advanceSiteCursor(store, events);
        if (!wasBaselined) {
          since = Number(store.siteEventCursor) || 0;
          if (events.length < 100) break;
          continue;
        }
        freshAll = fresh;
        break;
      }
      const sentIds = new Set(store.sentEventIds || []);
      freshAll = freshAll.filter((ev) => {
        if (sentIds.has(ev.id)) return false;
        if (isStaleEvent(ev)) {
          console.error('[habibi] skipping stale event', ev.id, ev.kind);
          return false;
        }
        return true;
      });
      saveStore(store);
      await maybeAutoFireCannon();
      await maybeFlushApothecary();
      await maybeFlushStock();
      const coaBurst = freshAll.filter((ev) => ev.kind === 'coa_added');
      let cannonLoaded = false;
      for (const ev of freshAll) {
        if (ev.kind === 'discord_sync' || ev.kind === 'discord_unlinked') {
          await discordRoleSync(ev);
          continue;
        }
        if (STOCK_KINDS.has(ev.kind)) {
          const s5 = loadStore();
          const q = s5.stockQueue || { lines: [] };
          q.lines.push({ topicId: stockTopicId(ev), discordChannelId: stockDiscordChannelId(ev), text: formatStockLine(ev) });
          q.dueAt = Date.now() + APOTHECARY_BATCH_MS;
          s5.stockQueue = q;
          saveStore(s5);
          continue;
        }
        if (ev.kind === 'apothecary_added') {
          const s4 = loadStore();
          const q = s4.apothecaryQueue || { names: [] };
          q.names.push(String(ev.detail || '').trim());
          q.dueAt = Date.now() + APOTHECARY_BATCH_MS;
          s4.apothecaryQueue = q;
          saveStore(s4);
          continue;
        }
        if (ev.kind === 'coa_added' && coaBurst.length >= CANNON_BURST_MIN) {
          if (!cannonLoaded) {
            cannonLoaded = true;
            await executeSiteActions(planSiteEventActions(ev, LIVE_DMS));
            await loadCannon(coaBurst.slice(1), coaBurst.length);
          }
          continue;
        }
        await executeSiteActions(planSiteEventActions(ev, LIVE_DMS));
        if (ev.kind === 'payment_confirmed') await discordVerifiedCustomer(ev);
      }
      if (freshAll.length) {
        const s3 = loadStore();
        s3.sentEventIds = (s3.sentEventIds || [])
          .concat(freshAll.map((ev) => ev.id)).slice(-500);
        saveStore(s3);
      }
    } catch (e) { console.error('[habibi] site poll failed:', e.message); }
    finally { sitePollRunning = false; }
  }

  // The sender's linked site orders, or null when the integration
  // is off or the site is unreachable (callers fall back quietly).
  async function fetchSiteOrders(tgUserId) {
    if (!SITE_ENABLED || !tgUserId) return null;
    try { return await siteClient.ordersFor(tgUserId); }
    catch (e) { console.error('[habibi] site orders fetch failed:', e.message); return null; }
  }

  // /start <code>: redeem a Habibi Labs account link code.
  async function runSiteLink(msg, code) {
    try {
      // Membership grant: verify MAIN-group membership (never
      // the staff alerts chat) and pass it to the site, which
      // grants member access on the link. SITE_GROUP_ID unset
      // means no grant. A refusal logs the chat id and raw
      // status/error so it is diagnosable from the logs alone.
      const check = SITE_GROUP_ID
        ? await checkGroupMembership(
          (chatId, userId) => bot.getChatMember(chatId, userId),
          SITE_GROUP_ID, msg.from.id)
        : { inGroup: false, status: '', error: 'SITE_GROUP_ID unset' };
      if (!check.inGroup) {
        console.error('[habibi] link grant refused: chat_id=' + SITE_GROUP_ID +
          ' user_id=' + msg.from.id + ' status=' + (check.status || '(none)') +
          (check.error ? ' error=' + check.error : ''));
      }
      const out = await siteClient.link(code, msg.from.id, msg.from.username || '', check.inGroup);
      return reply(msg, '✅ <b>Linked.</b> Your Telegram is now linked to your Habibi Labs account (' +
        esc(out.email || '') + '). Your site orders show here with /track and /orders.');
    } catch (e) {
      if (e && e.status === 404) {
        return reply(msg, 'That link has expired or was already used. Open your account page on habibilabs.net and tap Connect Telegram for a fresh one.');
      }
      if (e && e.status === 409) {
        return reply(msg, 'This Telegram account is already linked to a different Habibi Labs account. Disconnect it from that account\'s account page on habibilabs.net, then try again — or contact support.');
      }
      console.error('[habibi] site link failed:', e.message);
      return reply(msg, 'Linking did not go through just now — try again in a minute.');
    }
  }

  // /orders: the sender's Habibi Labs site orders.
  async function runSiteOrders(msg) {
    if (!SITE_ENABLED) return reply(msg, 'Website orders are not connected on this bot yet.');
    const res = await fetchSiteOrders(msg.from && msg.from.id);
    if (!res) return reply(msg, 'Could not reach the site just now — try again in a minute.');
    if (!res.linked) {
      return reply(msg, 'Your Telegram is not linked to a Habibi Labs site account yet.\n' + SITE_LINK_LINE);
    }
    if (!res.orders.length) return reply(msg, '🏪 <b>Habibi Labs site</b>\nNo site orders yet.');
    const parts = ['🏪 <b>Habibi Labs site orders</b>'];
    for (const o of res.orders.slice(0, 10)) parts.push(formatSiteOrderForBuyer(o));
    if (res.orders.length > 10) parts.push('…and ' + (res.orders.length - 10) + ' more.');
    return reply(msg, parts.join('\n'));
  }

  // ---------- /track (private reveal, DM only) ----------
  const GB_EMAIL_BUTTON = { text: 'Group buy order? Enter your order email.', callback_data: 'gb_email_lookup' };
  function sendTrackResults(msg, groups, tail, offerGbLookup) {
    const parts = ['🧾 <b>Your orders</b>'];
    for (const g of groups) {
      parts.push('<b>' + esc(g.label) + '</b>');
      for (const o of g.orders.slice(0, 5)) {
        parts.push(g.site ? formatSiteOrderForBuyer(o) : esc(formatOrderForBuyer(o)));
      }
      if (g.orders.length > 5) parts.push('…and ' + (g.orders.length - 5) + ' more.');
    }
    if (tail) parts.push(tail);
    const extra = offerGbLookup
      ? { reply_markup: { inline_keyboard: [[GB_EMAIL_BUTTON]] } } : undefined;
    return reply(msg, parts.join('\n'), extra);
  }

  async function runTrack(msg) {
    // EZFormz failure must never block the site orders: degrade
    // to site-only with a note (2026-12-11, EZFormz key 401).
    let gb = [];
    let gbDown = false;
    try { gb = await ezAllOrders(GB_FORM_ID); }
    catch (e) {
      gbDown = true;
      console.error('[habibi] /track EZFormz fetch failed:', e.message);
    }
    const groups = [
      { label: 'ARC November GB', orders: matchOrdersByUsername(gb, msg.from && msg.from.username) },
    ].filter((g) => g.orders.length);
    // Habibi Labs site orders ride alongside the GB output for
    // linked senders; unlinked senders get one line about linking.
    const site = await fetchSiteOrders(msg.from && msg.from.id);
    let tail = '';
    if (site && site.linked && site.orders.length) {
      groups.push({ label: 'Habibi Labs site', orders: site.orders, site: true });
    } else if (site && !site.linked) {
      tail = SITE_LINK_LINE;
    }
    if (gbDown) {
      tail = (tail ? tail + '\n' : '') +
        'Group buy lookup is unavailable right now — site orders above are current.';
    }
    if (groups.length) return sendTrackResults(msg, groups, tail, false);
    if (gbDown) return reply(msg, 'Could not reach the group buy order system just now — try again in a minute.' +
      (tail ? '\n\n' + tail : ''));
    return reply(msg, 'No site orders found for your linked account.' +
      (tail ? '\n\n' + tail : ''));
  }

  async function emailTrackLookup(msg, email) {
    let gb;
    try { gb = await ezAllOrders(GB_FORM_ID); }
    catch (e) { return reply(msg, 'Could not reach the order system just now — try again in a minute.'); }
    const orders = matchOrdersByEmail(gb, email);
    if (!orders.length) {
      return reply(msg, 'No orders under that email either. Double-check the address you ordered with — or ask in the group and ops will sort it out.');
    }
    return sendTrackResults(msg, [{ label: 'ARC November GB', orders }]);
  }

  // ---------- message handler ----------
  bot.on('message', (msg) => {
    try { handleMessage(msg); } catch (e) { console.error('[habibi] message handler error:', e.message); }
  });

  function handleMessage(msg) {
    if (!msg || !msg.from) return;
    rememberBuyer(msg);
    const text = (msg.text || '').trim();
    if (!text) return;
    // Launch phishing (Dec 19): fake "chat is moving" + Launch
    // mini-app posts, homoglyphs normalized before matching.
    if (!isPrivate(msg)) {
      const norm = text.toLowerCase().replace(/[аеоірсху]/g,
        (c) => ({ 'а': 'a', 'е': 'e', 'о': 'o', 'і': 'i', 'р': 'p', 'с': 'c', 'х': 'x', 'у': 'y' }[c] || c));
      if (/chat.*is moving/.test(norm) && /launch/.test(norm) && !/phishing|do not click/.test(norm)) {
        bot.deleteMessage(msg.chat.id, msg.message_id).catch(() => {});
        opsAlert('Deleted Launch phishing post from @' +
          (msg.from.username || msg.from.id) + ' in main group.').catch(() => {});
        return;
      }
    }

    if (text.startsWith('/')) {
      const parts = text.split(/\s+/);
      const cmd = parts[0].split('@')[0].toLowerCase();
      const arg = parts.slice(1).join(' ').trim();
      switch (cmd) {
        case '/start': {
          // A /start payload is a Habibi Labs site link code,
          // redeemed in DM only. In the group a payload is a
          // posted code: delete it and point to DM, never redeem.
          const act = startPayloadAction(isPrivate(msg), arg, SITE_ENABLED);
          if (act === 'track') return runTrack(msg);
          if (act === 'redeem') return runSiteLink(msg, arg);
          if (act === 'point_track') {
            return dmBounce(msg, '🔒 Tracking is private — your items and tracking number live in DM, never in the group.', 'track');
          }
          if (act === 'delete_and_point') {
            deleteMsg(msg);
            return dmBounce(msg, LINK_GROUP_POINTER);
          }
          return reply(msg, WELCOME);
        }
        case '/link': {
          // Same group safety: codes are processed in DM only.
          const act = linkCommandAction(isPrivate(msg), arg, SITE_ENABLED);
          if (act === 'redeem') return runSiteLink(msg, arg);
          if (act === 'point_dm') {
            return reply(msg, 'Use the Connect Telegram button on your habibilabs.net account page and I will link you here automatically.');
          }
          if (act === 'delete_and_point') deleteMsg(msg);
          return dmBounce(msg, LINK_GROUP_POINTER);
        }
        case '/help':
          return reply(msg, HELP);
        case '/cancel':
          clearSession(msg.chat.id);
          return reply(msg, 'Cancelled. Send /help for the command list.');
        case '/whereami':
          return reply(msg,
            'chat_id: <code>' + msg.chat.id + '</code>\n' +
            'message_thread_id: <code>' + (msg.message_thread_id || '(none)') + '</code>\n' +
            'chat type: ' + esc(msg.chat.type || '') + '\n' +
            'your id: <code>' + msg.from.id + '</code>');
        case '/track': {
          if (!isPrivate(msg)) {
            return dmBounce(msg, '🔒 Tracking is private — your items and tracking number live in DM, never in the group.', 'track');
          }
          return runTrack(msg);
        }
        case '/orders': {
          if (!isPrivate(msg)) {
            return dmBounce(msg, '🔒 Website orders are private — DM me /orders and I will show yours there.');
          }
          return runSiteOrders(msg);
        }
        case '/gbstatus': {
          // Ops DM + Ameir's DM only, unlisted: forces a poll
          // and replies with the counts. Everywhere else:
          // silence — no counts and no refusal reply.
          if (!gbStatusAllowed(msg, OPS_CHAT_ID, AMEIR_CHAT_ID)) return;
          return pollOnce().then(() => {
            const store = loadStore();
            return reply(msg, '✅ Poll done.\n' + esc(boardText(store.gbCounts, new Date())));
          });
        }
        default:
          return; // unknown command — stay quiet
      }
    }

    // Plain text: only the DM email lookup consumes it.
    if (!isPrivate(msg)) return;
    const s = getSession(msg.chat.id);
    if (s && s.flow === 'track_email') {
      clearSession(msg.chat.id);
      return emailTrackLookup(msg, text);
    }
    return say(msg.chat.id, 'Send /help for what I can do.');
  }

  const conflictTimes = [];
  let standingDown = false;
  bot.on('polling_error', (e) => {
    console.error('[habibi] polling error:', e.message);
    if (standingDown || !/409|Conflict/i.test(e.message || '')) return;
    conflictTimes.push(Date.now());
    if (shouldStandDown(conflictTimes)) {
      standingDown = true;
      console.error('[habibi] repeated 409 Conflict — another instance owns this token; standing down.');
      try { bot.stopPolling(); } catch (err) { /* already stopped */ }
      // Shared service: stop this bot only, never exit the process.
      clearInterval(pollTimer);
      if (sitePollTimer) clearInterval(sitePollTimer);
    }
  });

  // First poll shortly after boot, then on the interval.
  setTimeout(() => { pollOnce().catch(() => {}); }, 5000);
  const pollTimer = setInterval(() => { pollOnce().catch(() => {}); }, POLL_INTERVAL_MS);
  // Site event feed: same shape, faster loop (order alerts should
  // feel live). Disabled entirely when the integration is off.
  let sitePollTimer = null;
  if (SITE_ENABLED) {
    setTimeout(() => { pollSiteOnce().catch(() => {}); }, 8000);
    sitePollTimer = setInterval(() => { pollSiteOnce().catch(() => {}); }, SITE_POLL_MS);
  }
}
