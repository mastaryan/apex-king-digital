// Apex dashboard — SQLite engine (2026-12-23 migration off paid Render PG).
// Presents the same { query(sql, params) -> {rows, rowCount}, connect() }
// surface as the pg Pool, translating the PG dialect this codebase uses
// ($n placeholders, now(), gen_random_uuid(), ILIKE, ANY, jsonb ->>,
// casts, INTERVAL, DISTINCT ON, TRUNCATE, DDL types) to node:sqlite.
// Row values are converted back to pg shapes: booleans as true/false,
// jsonb/text[] as parsed JS, timestamptz/date as Date, bytea as Buffer.
// Selected only when DB_ENGINE=sqlite (see db/pg.js); PG stays fallback.
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

function sqlitePath() {
  if (process.env.SQLITE_PATH) return process.env.SQLITE_PATH;
  if (fs.existsSync("/data")) return "/data/dashboard.db";
  return path.join(__dirname, "..", "data", "dashboard.db");
}

// Column-kind knowledge: hardcoded for schema.sql tables, extended at
// runtime from _meta_coltypes (written by the PG->SQLite migration for
// every table it copies, incl. bot tables not in schema.sql).
const BOOL_COLS = new Set(["invoice_gate_hold", "is_test", "is_auto", "skipped_paid",
  "suppressed_by_ryan", "is_thin", "is_reaudit", "adult_ok", "tivimate_bundle",
  "email_opt_out", "ok"]);
const JSON_COLS = new Set(["lines", "payload", "flags", "products"]);
const DATE_COLS = new Set(["last_seen", "delete_at", "joined_at", "seen_at",
  "welcomed_at", "done_at", "banned_at", "start_date", "end_date", "audit_date",
  "renewal_date", "due_date", "domain_renewal", "hosting_renewal",
  "ledger_posted_for", "renewal_email_sent_for", "winback_sent_for", "sent_at"]);
function isDateCol(c) { return DATE_COLS.has(c) || /_at$/.test(c); }

let db = null;
let metaLoaded = false;
function getDb() {
  if (db) return db;
  const { DatabaseSync } = require("node:sqlite");
  const file = sqlitePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;");
  db.function("gen_random_uuid", () => crypto.randomUUID());
  db.function("now", () => new Date().toISOString());
  return db;
}
function loadMeta() {
  if (metaLoaded) return;
  metaLoaded = true;
  try {
    const rows = getDb().prepare("SELECT col, kind FROM _meta_coltypes").all();
    for (const r of rows) {
      if (r.kind === "bool") BOOL_COLS.add(r.col);
      else if (r.kind === "json") JSON_COLS.add(r.col);
      else if (r.kind === "date") DATE_COLS.add(r.col);
    }
  } catch { /* meta table not created yet (pre-migration) */ }
}
function resetMeta() { metaLoaded = false; loadMeta(); }

// ---------- SQL translation ----------
function splitStatements(sql) {
  const out = [];
  let cur = "", inStr = false, inDollar = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i], two = sql.slice(i, i + 2);
    if (inDollar) { cur += ch; if (two === "$$") { cur += "$"; i++; inDollar = false; } continue; }
    if (inStr) { cur += ch; if (ch === "'") { if (sql[i + 1] === "'") { cur += "'"; i++; } else inStr = false; } continue; }
    if (two === "$$") { inDollar = true; cur += two; i++; continue; }
    if (ch === "'") { inStr = true; cur += ch; continue; }
    if (ch === ";") { if (cur.trim()) out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function translateDDL(sql) {
  return sql.replace(/::[a-zA-Z_][a-zA-Z0-9_]*(\[\])?/g, "")
    .replace(/\bCITEXT\b/gi, "TEXT COLLATE NOCASE")
    .replace(/\bUUID\b/gi, "TEXT")
    .replace(/\bTIMESTAMPTZ\b/gi, "TEXT")
    .replace(/\bTIMESTAMP\b/gi, "TEXT")
    .replace(/\bJSONB\b/gi, "TEXT")
    .replace(/\bBYTEA\b/gi, "BLOB")
    .replace(/\bBOOLEAN\b/gi, "INTEGER")
    .replace(/\bBIGSERIAL\b/gi, "INTEGER")
    .replace(/\bSERIAL\b/gi, "INTEGER")
    .replace(/\bBIGINT\b/gi, "INTEGER")
    .replace(/\bTEXT\[\]/gi, "TEXT")
    .replace(/DEFAULT\s+now\(\)/gi, "DEFAULT (now())")
    .replace(/DEFAULT\s+gen_random_uuid\(\)/gi, "DEFAULT (gen_random_uuid())")
    .replace(/DEFAULT\s+FALSE/gi, "DEFAULT 0")
    .replace(/DEFAULT\s+TRUE/gi, "DEFAULT 1")
    .replace(/DEFAULT\s+'\{\}'/g, "DEFAULT '[]'");
}

// Regex-replace only outside single-quoted literals (seed notes contain
// literal "$150" which must not become a placeholder).
function replaceOutsideQuotes(s, re, fn) {
  let out = "", buf = "", inStr = false;
  const flush = () => { out += buf.replace(re, fn); buf = ""; };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      out += ch;
      if (ch === "'") { if (s[i + 1] === "'") { out += "'"; i++; } else inStr = false; }
      continue;
    }
    if (ch === "'") { flush(); inStr = true; out += ch; continue; }
    buf += ch;
  }
  flush();
  return out;
}

function jsonTranslate(s) {
  s = s.replace(/jsonb_typeof\((\w+)\)/gi, "json_type($1)");
  const aliases = [];
  s = s.replace(/jsonb_array_elements\((\w+)\)\s+AS\s+(\w+)/gi, (w, col, alias) => {
    aliases.push(alias);
    return "json_each(" + col + ") AS " + alias;
  });
  s = s.replace(/jsonb_array_elements\((\w+)\)/gi, "json_each($1)");
  for (const a of aliases) {
    s = s.replace(new RegExp("\\b" + a + "\\s*->>?\\s*'([^']+)'", "g"),
      "json_extract(" + a + ".value, '$.$1')");
  }
  s = s.replace(/(\w+)\s*->>\s*'([^']+)'/g, "json_extract($1, '$.$2')");
  s = s.replace(/(\w+)\s*->\s*'([^']+)'/g, "json_extract($1, '$.$2')");
  return s;
}

function translate(sql, params) {
  let s = sql;
  let p = (params || []).slice();

  // DISTINCT ON (col) ... ORDER BY col, rest  ->  window-function wrapper.
  const distinctOn = s.match(/^\s*SELECT\s+DISTINCT\s+ON\s*\((\w+)\)\s+([\s\S]+?)\s+FROM\s+(\w+)([\s\S]*?)\s+ORDER\s+BY\s+([\s\S]+)$/i);
  if (distinctOn) {
    const [, col, cols, table, rest, order] = distinctOn;
    const orderRest = order.replace(new RegExp("^\\s*" + col + "\\s*,?\\s*", "i"), "");
    s = "SELECT " + cols + " FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY " + col +
      " ORDER BY " + (orderRest || col) + ") AS _rn FROM " + table + rest +
      ") WHERE _rn = 1 ORDER BY " + col;
  }

  // jsonb helpers
  s = jsonTranslate(s);

  // date arithmetic: CURRENT_DATE - INTERVAL '31 days'
  s = s.replace(/CURRENT_DATE\s*-\s*INTERVAL\s*'(\d+)\s+days?'/gi, "date('now', '-$1 days')");
  s = s.replace(/CURRENT_DATE\s*\+\s*INTERVAL\s*'(\d+)\s+days?'/gi, "date('now', '+$1 days')");
  s = s.replace(/\bnow\(\)\s*-\s*INTERVAL\s*'(\d+)\s+days?'/gi, "datetime('now', '-$1 days')");

  s = s.replace(/\bILIKE\b/gi, "LIKE");

  // = ANY($n) with array param -> IN (?,...)
  const anyRe = /=\s*ANY\(\$(\d+)\)/gi;
  let m;
  const anyParams = {};
  while ((m = anyRe.exec(s))) {
    const idx = Number(m[1]) - 1;
    const arr = Array.isArray(p[idx]) ? p[idx] : [p[idx]];
    anyParams[m[1]] = arr;
  }
  for (const k of Object.keys(anyParams)) {
    const arr = anyParams[k];
    const marks = arr.map(() => "?").join(",") || "NULL";
    s = s.replace(new RegExp("=\\s*ANY\\(\\$" + k + "\\)", "gi"), "IN (" + marks + ")");
  }

  // strip PG casts ::type / ::type[]
  s = replaceOutsideQuotes(s, /::[a-zA-Z_][a-zA-Z0-9_]*(\[\])?/g, "");

  // placeholders $n -> ?, expanding ANY arrays, reordering params
  const outParams = [];
  s = replaceOutsideQuotes(s, /\$(\d+)/g, (whole, n) => {
    outParams.push(convertParam(p[Number(n) - 1]));
    return "?";
  });
  // ANY expansion: '?' marks from IN (...) need their values spliced in
  // at the right position. Rebuild: walk final SQL left to right; marks
  // that came from IN-lists were recorded before placeholder rewrite.
  if (Object.keys(anyParams).length) {
    // Re-run translation deterministically with a token approach.
    return translateWithAny(sql, params);
  }
  return { sql: s, params: outParams };
}

// Token-based path used only when ANY($n) is present: replace each $n
// (and ANY group) with a unique token, then substitute left-to-right so
// parameter order matches the final '?' order.
function translateWithAny(sql, params) {
  let s = sql;
  s = jsonTranslate(s);
  s = s.replace(/\bILIKE\b/gi, "LIKE");
  s = replaceOutsideQuotes(s, /::[a-zA-Z_][a-zA-Z0-9_]*(\[\])?/g, "");
  const groups = [];
  s = s.replace(/=\s*ANY\(\$(\d+)\)/gi, (w, n) => {
    const arr = Array.isArray(params[Number(n) - 1]) ? params[Number(n) - 1] : [params[Number(n) - 1]];
    groups.push(arr);
    return "IN (\u0001ANY" + (groups.length - 1) + "\u0001)";
  });
  s = replaceOutsideQuotes(s, /\$(\d+)/g, (w, n) => "\u0001P" + (Number(n) - 1) + "\u0001");
  const out = [];
  s = s.replace(/\u0001(ANY|P)(\d+)\u0001/g, (w, kind, n) => {
    if (kind === "P") { out.push(convertParam(params[Number(n)])); return "?"; }
    const arr = groups[Number(n)];
    if (!arr.length) return "NULL";
    for (const v of arr) out.push(convertParam(v));
    return arr.map(() => "?").join(",");
  });
  return { sql: s, params: out };
}

function convertParam(v) {
  if (v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString();
  if (Buffer.isBuffer(v)) return v;
  if (v !== null && typeof v === "object") return JSON.stringify(v);
  return v;
}

function convertRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) { out[k] = null; continue; }
    if (BOOL_COLS.has(k) && (v === 0 || v === 1)) { out[k] = v === 1; continue; }
    if (JSON_COLS.has(k) && typeof v === "string") {
      try { out[k] = JSON.parse(v); } catch { out[k] = k === "products" ? [] : v; }
      continue;
    }
    if (isDateCol(k) && typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)) {
      const d = new Date(v.length === 10 ? v + "T00:00:00.000Z" : v);
      out[k] = isNaN(d) ? v : d;
      continue;
    }
    if (v instanceof Uint8Array && !Buffer.isBuffer(v)) { out[k] = Buffer.from(v); continue; }
    out[k] = v;
  }
  return out;
}

// ---------- execution ----------
let lockChain = Promise.resolve();
function withLock(fn) {
  const run = lockChain.then(fn, fn);
  lockChain = run.then(() => {}, () => {});
  return run;
}

function execOne(sql, params) {
  const d = getDb();
  loadMeta();
  const trimmed = sql.trim().replace(/;$/, "");
  const head = trimmed.slice(0, 40).toUpperCase();

  if (/^CREATE EXTENSION/i.test(trimmed) || /^DO\s+\$\$/i.test(trimmed)) return { rows: [], rowCount: 0 };
  if (/^ALTER TABLE\s+\w+\s+(DROP|ADD)\s+CONSTRAINT/i.test(trimmed)) return { rows: [], rowCount: 0 };
  const alterAdd = trimmed.match(/^ALTER TABLE\s+(\w+)\s+ADD COLUMN IF NOT EXISTS\s+([\s\S]+)$/i);
  if (alterAdd) {
    const colName = alterAdd[2].trim().split(/\s+/)[0];
    const cols = d.prepare("PRAGMA table_info(" + alterAdd[1] + ")").all();
    if (!cols.length) return { rows: [], rowCount: 0 }; // table not created yet; CREATE will include it or migration adds it
    if (cols.some((c) => c.name === colName)) return { rows: [], rowCount: 0 };
    d.exec("ALTER TABLE " + alterAdd[1] + " ADD COLUMN " + translateDDL(alterAdd[2]));
    return { rows: [], rowCount: 0 };
  }
  if (/^TRUNCATE/i.test(trimmed)) {
    const tables = trimmed.replace(/^TRUNCATE\s+/i, "").replace(/\s+CASCADE\s*$/i, "")
      .split(",").map((t) => t.trim()).filter(Boolean);
    for (const t of tables) d.exec("DELETE FROM " + t);
    return { rows: [], rowCount: 0 };
  }
  if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(trimmed)) {
    try { d.exec(trimmed.split(/\s+/)[0].toUpperCase()); } catch (e) {
      if (!/no transaction|already/i.test(e.message)) throw e;
    }
    return { rows: [], rowCount: 0 };
  }
  if (/^CREATE (TABLE|INDEX|UNIQUE INDEX)/i.test(trimmed)) {
    d.exec(translateDDL(trimmed));
    return { rows: [], rowCount: 0 };
  }

  const t = translate(trimmed, params || []);
  const stmt = d.prepare(t.sql);
  if (/^\s*(SELECT|WITH)/i.test(t.sql) || /\bRETURNING\b/i.test(t.sql)) {
    const rows = stmt.all(...t.params).map(convertRow);
    return { rows, rowCount: rows.length };
  }
  const info = stmt.run(...t.params);
  return { rows: [], rowCount: Number(info.changes) };
}

function stripLineComments(sql) {
  let out = "", inStr = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inStr) { out += ch; if (ch === "'") { if (sql[i + 1] === "'") { out += "'"; i++; } else inStr = false; } continue; }
    if (ch === "'") { inStr = true; out += ch; continue; }
    if (ch === "-" && sql[i + 1] === "-") { while (i < sql.length && sql[i] !== "\n") i++; out += "\n"; continue; }
    out += ch;
  }
  return out;
}

function execMaybeMulti(sql, params) {
  const stmts = splitStatements(stripLineComments(sql));
  if (stmts.length <= 1) return execOne(sql, params);
  // Schema files: run each statement; seeds use ON CONFLICT DO NOTHING.
  let last = { rows: [], rowCount: 0 };
  for (const st of stmts) {
    if (/^\s*--/.test(st)) continue;
    try { last = execOne(st, params); }
    catch (e) { e.message += " | stmt: " + st.slice(0, 160); throw e; }
  }
  return last;
}

function makeClient(release) {
  return {
    query: (sql, params) => Promise.resolve().then(() => execMaybeMulti(sql, params)),
    release: release || (() => {}),
  };
}

const pool = {
  query: (sql, params) => withLock(() => execMaybeMulti(sql, params)),
  connect: () => new Promise((resolve) => {
    // Hold the global lock until release() so a BEGIN..COMMIT sequence
    // is not interleaved with other queries on the single connection.
    let releaseFn;
    const held = new Promise((r) => { releaseFn = r; });
    withLock(() => { resolve(makeClient(() => releaseFn())); return held; });
  }),
  end: async () => { if (db) { db.close(); db = null; } },
  on: () => {},
};

module.exports = { getSqlitePool: () => pool, getDb, sqlitePath, resetMeta, translate, execOne };
