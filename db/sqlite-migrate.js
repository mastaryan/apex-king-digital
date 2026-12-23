// One-time PG -> SQLite copy (2026-12-23). Runs ON the Render service
// (this box cannot reach PG). Admin-authenticated endpoint only; refuses
// to overwrite a live SQLite DB without an explicit confirm string.
// Idempotent before cutover: drops + recreates each SQLite table from
// the live PG schema, copies every row, verifies count + checksum.
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

function sqliteType(pgType, udt) {
  if (udt === "citext") return "TEXT COLLATE NOCASE";
  switch (pgType) {
    case "boolean": return "INTEGER";
    case "integer": case "bigint": case "smallint": return "INTEGER";
    case "numeric": case "real": case "double precision": return "REAL";
    case "bytea": return "BLOB";
    default: return "TEXT"; // uuid, text, varchar, date, timestamptz, jsonb, arrays
  }
}
function colKind(pgType, udt) {
  if (pgType === "boolean") return "bool";
  if (pgType === "jsonb" || pgType === "json" || pgType === "ARRAY") return "json";
  if (pgType === "date" || /timestamp/.test(pgType)) return "date";
  return null;
}
function defaultExpr(col) {
  const d = (col.column_default || "").toLowerCase();
  if (d.includes("gen_random_uuid")) return " DEFAULT (gen_random_uuid())";
  if (d.includes("now()")) return " DEFAULT (now())";
  if (col.data_type === "boolean") return d.includes("true") ? " DEFAULT 1" : " DEFAULT 0";
  if (col.data_type === "jsonb" || col.data_type === "json")
    return d.includes("[]") ? " DEFAULT '[]'" : " DEFAULT '{}'";
  if (col.data_type === "ARRAY") return " DEFAULT '[]'";
  const m = (col.column_default || "").match(/^'((?:[^']|'')*)'::/);
  if (m) return " DEFAULT '" + m[1] + "'";
  const n = (col.column_default || "").match(/^(-?\d+(\.\d+)?)/);
  if (n) return " DEFAULT " + n[1];
  if (d.includes("nextval")) return ""; // serial: INTEGER PK-ish, app never inserts seq
  return "";
}
function convertValue(v, col) {
  if (v === null || v === undefined) return null;
  if (col.data_type === "boolean") return v ? 1 : 0;
  if (v instanceof Date) {
    return col.data_type === "date" ? v.toISOString().slice(0, 10) : v.toISOString();
  }
  if (Buffer.isBuffer(v)) return v;
  if (typeof v === "object") return JSON.stringify(v);
  if ((col.data_type === "numeric" || col.data_type === "bigint") && typeof v === "string")
    return Number(v);
  return v;
}
function checksum(rows) {
  // Canonical order: PG and SQLite collations sort keys differently.
  const canon = rows.map((r) => JSON.stringify(r.map((v) =>
    Buffer.isBuffer(v) ? "buf:" + v.toString("base64") : v))).sort();
  const h = crypto.createHash("sha256");
  for (const line of canon) { h.update(line); h.update("\n"); }
  return h.digest("hex").slice(0, 16);
}
function checksumOld(rows) {
  const h = crypto.createHash("sha256");
  for (const r of rows) {
    h.update(JSON.stringify(r.map((v) => (Buffer.isBuffer(v) ? "buf:" + v.toString("base64") : v))));
    h.update("\n");
  }
  return h.digest("hex").slice(0, 16);
}

async function migratePgToSqlite() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL not set");
  const { Pool } = require("pg");
  const { sslFor } = require("./pg");
  const sqlite = require("./sqlite");
  const pg = new Pool({ connectionString: process.env.DATABASE_URL, ssl: sslFor(process.env.DATABASE_URL), max: 2 });
  try {
    const tables = (await pg.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name")).rows
      .map((r) => r.table_name);
    const report = [];
    const d = sqlite.getDb();
    d.exec("CREATE TABLE IF NOT EXISTS _meta_coltypes (tbl TEXT, col TEXT, kind TEXT, PRIMARY KEY (tbl, col))");
    for (const table of tables) {
      const cols = (await pg.query(
        "SELECT column_name, data_type, udt_name, column_default, ordinal_position " +
        "FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position",
        [table])).rows;
      const pk = (await pg.query(
        "SELECT kcu.column_name FROM information_schema.table_constraints tc " +
        "JOIN information_schema.key_column_usage kcu ON tc.constraint_name=kcu.constraint_name " +
        "AND tc.table_schema=kcu.table_schema WHERE tc.table_schema='public' AND tc.table_name=$1 " +
        "AND tc.constraint_type='PRIMARY KEY' ORDER BY kcu.ordinal_position", [table])).rows
        .map((r) => r.column_name);
      const colDefs = cols.map((c) =>
        '"' + c.column_name + '" ' + sqliteType(c.data_type, c.udt_name) + defaultExpr(c));
      if (pk.length) colDefs.push("PRIMARY KEY (" + pk.map((c) => '"' + c + '"').join(", ") + ")");
      const orderBy = pk.length ? pk.map((c) => '"' + c + '"').join(", ") : "1";
      const srcRows = (await pg.query('SELECT * FROM "' + table + '" ORDER BY ' + orderBy)).rows;
      const converted = srcRows.map((r) => cols.map((c) => convertValue(r[c.column_name], c)));

      d.exec("BEGIN");
      try {
        d.exec('DROP TABLE IF EXISTS "' + table + '"');
        d.exec('CREATE TABLE "' + table + '" (' + colDefs.join(", ") + ")");
        const ins = d.prepare('INSERT INTO "' + table + '" (' +
          cols.map((c) => '"' + c.column_name + '"').join(", ") + ") VALUES (" +
          cols.map(() => "?").join(", ") + ")");
        for (const row of converted) ins.run(...row);
        d.prepare("DELETE FROM _meta_coltypes WHERE tbl = ?").run(table);
        const metaIns = d.prepare("INSERT OR REPLACE INTO _meta_coltypes (tbl, col, kind) VALUES (?, ?, ?)");
        for (const c of cols) {
          const kind = colKind(c.data_type, c.udt_name);
          if (kind) metaIns.run(table, c.column_name, kind);
        }
        d.exec("COMMIT");
      } catch (e) { try { d.exec("ROLLBACK"); } catch {} throw new Error(table + ": " + e.message); }

      // Unique indexes (needed for ON CONFLICT targets); skip PK + partials sqlite can't mirror simply.
      const idx = (await pg.query(
        "SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND tablename=$1", [table])).rows;
      for (const { indexdef } of idx) {
        if (!/CREATE UNIQUE INDEX/i.test(indexdef)) continue;
        if (/WHERE/i.test(indexdef) && !/WHERE\s+\w+\s+IS NOT NULL/i.test(indexdef)) continue;
        let def = indexdef.replace(/public\./g, "").replace(/USING \w+ /i, "");
        // partial unique (email WHERE NOT NULL): sqlite supports partial indexes too
        try { d.exec(def); } catch (e) { /* PK-equivalent index already exists */ }
      }

      const dstRows = d.prepare('SELECT * FROM "' + table + '" ORDER BY ' + orderBy).all()
        .map((r) => cols.map((c) => {
          const v = r[c.column_name];
          return v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v) : v;
        }));
      const srcSum = checksum(converted), dstSum = checksum(dstRows);
      report.push({ table, pgRows: srcRows.length, sqliteRows: dstRows.length,
        checksumMatch: srcSum === dstSum, checksum: srcSum });
      if (srcRows.length !== dstRows.length || srcSum !== dstSum)
        throw new Error("verification failed for " + table);
    }
    sqlite.resetMeta();
    return { tables: report, totalRows: report.reduce((a, r) => a + r.sqliteRows, 0) };
  } finally {
    await pg.end().catch(() => {});
  }
}

function backupSnapshot() {
  const sqlite = require("./sqlite");
  const tmp = path.join(os.tmpdir(), "dashboard-backup-" + Date.now() + ".db");
  const d = sqlite.getDb();
  d.prepare("VACUUM INTO ?").run(tmp);
  const buf = fs.readFileSync(tmp);
  fs.unlinkSync(tmp);
  return buf;
}

module.exports = { migratePgToSqlite, backupSnapshot };
