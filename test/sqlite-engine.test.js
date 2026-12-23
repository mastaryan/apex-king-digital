// SQLite engine (db/sqlite.js) tests — PG-dialect shim over node:sqlite.
// Run: node --test test/sqlite-engine.test.js
"use strict";
const { test, before } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.SQLITE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "apex-sqlite-")), "t.db");
process.env.DB_ENGINE = "sqlite";
process.env.USE_POSTGRES = "1";
const { getPool, pgEnabled, dbEngine } = require("../db/pg");
const pool = getPool();

before(async () => {
  assert.strictEqual(dbEngine(), "sqlite");
  assert.strictEqual(pgEnabled(), true);
  const schema = fs.readFileSync(path.join(__dirname, "..", "db", "schema.sql"), "utf8");
  await pool.query(schema); // full PG schema must load through the shim
  await pool.query(schema); // idempotent second run
});

test("mrtv customer insert: uuid default, bool, jsonb lines, dates", async () => {
  const { rows } = await pool.query(
    "INSERT INTO mrtv_customers (name, email, plan, start_date, end_date, lines, adult_ok, tv_count) " +
    "VALUES ($1,$2,'yearly','2026-12-01','2027-12-01',$3::jsonb,$4,2) RETURNING *",
    ["Test Person", "Test@Example.com", JSON.stringify([{ tv: 1, username: "u1", password: "p1", demo: false }]), true]);
  const c = rows[0];
  assert.match(c.id, /^[0-9a-f-]{36}$/);
  assert.strictEqual(c.adult_ok, true);
  assert.strictEqual(c.email_opt_out, false);
  assert.deepStrictEqual(c.lines[0].username, "u1");
  assert.strictEqual(c.end_date.toISOString().slice(0, 10), "2027-12-01");
  assert.ok(c.created_at instanceof Date);
  // jsonb_array_elements + ->> lookup (provisioning order-code path)
  const hit = await pool.query(
    "SELECT id FROM mrtv_customers WHERE lines IS NOT NULL AND jsonb_typeof(lines) = 'array' " +
    "AND EXISTS (SELECT 1 FROM jsonb_array_elements(lines) AS l WHERE l->>'username' = $1 AND l->>'password' = $2)",
    ["u1", "p1"]);
  assert.strictEqual(hit.rows.length, 1);
  // referral-count shape: COALESCE((l->>'demo')::boolean,false)=false
  const rc = await pool.query(
    "SELECT COUNT(*)::int AS n FROM mrtv_customers WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(lines) AS l " +
    "WHERE COALESCE((l->>'demo')::boolean, false) = false)");
  assert.strictEqual(rc.rows[0].n, 1);
});

test("unsubscribe: opt-out update + read back", async () => {
  await pool.query("ALTER TABLE mrtv_customers ADD COLUMN IF NOT EXISTS email_opt_out BOOLEAN NOT NULL DEFAULT FALSE");
  const { rowCount } = await pool.query(
    "UPDATE mrtv_customers SET email_opt_out = TRUE WHERE lower(email) = lower($1)", ["test@example.com"]);
  assert.strictEqual(rowCount, 1);
  const { rows } = await pool.query("SELECT email_opt_out FROM mrtv_customers WHERE email ILIKE $1", ["TEST@EXAMPLE.COM"]);
  assert.strictEqual(rows[0].email_opt_out, true);
});

test("ledger payload ->> and seq", async () => {
  await pool.query(
    "INSERT INTO mrtv_ledger_events (kind, payload, note) VALUES ('order', $1::jsonb, 't')",
    [JSON.stringify({ customer: "Test Person", gross_c: 9500 })]);
  const { rows } = await pool.query(
    "SELECT payload FROM mrtv_ledger_events WHERE kind='order' AND payload->>'customer' = $1", ["Test Person"]);
  assert.strictEqual(rows[0].payload.gross_c, 9500);
  const seed = await pool.query("SELECT COUNT(*)::int AS n FROM mrtv_ledger_events WHERE kind='seed'");
  assert.strictEqual(seed.rows[0].n, 1); // schema seed loaded once despite double schema run
});

test("audit purchase ANY + DISTINCT ON + invoice gate bool", async () => {
  await pool.query("INSERT INTO audits (id, domain, masked_domain, label, audit_date) VALUES ('a900','x.com','x**.com','Fair','2026-01-01')");
  await pool.query("INSERT INTO audits (id, domain, masked_domain, label, audit_date) VALUES ('a901','x.com','x**.com','Healthy','2026-06-01')");
  await pool.query(
    "INSERT INTO audit_purchases (audit_id, kind, amount_cents, is_test) VALUES ('a901','bundle',4000,$1)", [false]);
  const { rows } = await pool.query(
    "SELECT kind FROM audit_purchases WHERE audit_id=$1 AND kind = ANY($2) AND is_test = FALSE", ["a901", ["audit", "bundle"]]);
  assert.strictEqual(rows[0].kind, "bundle");
  const latest = await pool.query(
    "SELECT DISTINCT ON (domain) id, domain, audit_date FROM audits WHERE domain NOT LIKE '%example%' " +
    "ORDER BY domain, audit_date DESC NULLS LAST, id DESC");
  assert.strictEqual(latest.rows.find((r) => r.domain === "x.com").id, "a901");

  await pool.query("INSERT INTO sites (id, name, url, invoice_gate_hold) VALUES ('s1','S','https://s.example',$1)", [true]);
  const s = await pool.query("SELECT invoice_gate_hold FROM sites WHERE id='s1'");
  assert.strictEqual(s.rows[0].invoice_gate_hold, true);
  // store mirror delete shape: NOT (id = ANY($1))
  await pool.query("INSERT INTO invoices (id, site_id, status) VALUES ('in_1','s1','open'),('in_2','s1','open')");
  const del = await pool.query("DELETE FROM invoices WHERE site_id = $1 AND NOT (id = ANY($2))", ["s1", ["in_1"]]);
  assert.strictEqual(del.rowCount, 1);
});

test("customers products array + ON CONFLICT upsert + transaction rollback", async () => {
  const { rows } = await pool.query(
    "INSERT INTO customers (display_name, products) VALUES ($1,$2) RETURNING *",
    ["Cust", JSON.stringify(["website", "gbp"])]);
  assert.deepStrictEqual(rows[0].products, ["website", "gbp"]);
  await pool.query("INSERT INTO mrtv_bot_state (key, value) VALUES ('k','v1') ON CONFLICT (key) DO UPDATE SET value=$1", ["v1"])
    .catch(async () => {
      await pool.query("CREATE TABLE IF NOT EXISTS mrtv_bot_state (key TEXT PRIMARY KEY, value TEXT, updated_at TIMESTAMPTZ DEFAULT now())");
      await pool.query("INSERT INTO mrtv_bot_state (key, value) VALUES ('k','v1') ON CONFLICT (key) DO UPDATE SET value=$1", ["v1"]);
    });
  await pool.query("INSERT INTO mrtv_bot_state (key, value) VALUES ('k','v2') ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()", ["v2"]);
  const kv = await pool.query("SELECT value FROM mrtv_bot_state WHERE key='k'");
  assert.strictEqual(kv.rows[0].value, "v2");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM customers");
    await client.query("ROLLBACK");
  } finally { client.release(); }
  const n = await pool.query("SELECT COUNT(*)::int AS n FROM customers");
  assert.strictEqual(n.rows[0].n, 1);
});

test("archive interval query shape", async () => {
  await pool.query(
    "INSERT INTO mrtv_customers (name, plan, start_date, end_date) VALUES ('Old','monthly','2025-01-01','2025-02-01')");
  const arch = await pool.query(
    "UPDATE mrtv_customers SET archived_at = now(), archive_reason = 'expired' " +
    "WHERE archived_at IS NULL AND end_date IS NOT NULL AND end_date < CURRENT_DATE - INTERVAL '31 days' RETURNING id, name");
  assert.deepStrictEqual(arch.rows.map((r) => r.name), ["Old"]);
});
