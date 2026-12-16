// M.R. TV broadcast unsubscribe (CAN-SPAM) unit tests.
// Run: node --test test/mrtv-unsubscribe.test.js
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");

process.env.API_TOKEN = "test-secret";
const {
  signUnsubscribeToken,
  verifyUnsubscribeToken,
  unsubscribeUrl,
  appendUnsubscribeFooter,
  partitionBroadcastRecipients,
} = require("../db/mrtv-provision");

const ID = "123e4567-e89b-12d3-a456-426614174000";
const OTHER_ID = "123e4567-e89b-12d3-a456-426614174001";

test("token sign/verify round trip", () => {
  const t = signUnsubscribeToken(ID);
  assert.match(t, /^[0-9a-f]{64}$/);
  assert.strictEqual(verifyUnsubscribeToken(ID, t), true);
});

test("token rejects wrong customer, tampering, and garbage", () => {
  const t = signUnsubscribeToken(ID);
  assert.strictEqual(verifyUnsubscribeToken(OTHER_ID, t), false);
  const flipped = (t[0] === "a" ? "b" : "a") + t.slice(1);
  assert.strictEqual(verifyUnsubscribeToken(ID, flipped), false);
  assert.strictEqual(verifyUnsubscribeToken(ID, ""), false);
  assert.strictEqual(verifyUnsubscribeToken(ID, "not-a-token"), false);
  assert.strictEqual(verifyUnsubscribeToken(ID, null), false);
  assert.strictEqual(verifyUnsubscribeToken(ID, t, "other-secret"), false);
});

test("unsubscribeUrl points at dashboard host with signed token", () => {
  const url = unsubscribeUrl(ID);
  assert.ok(url.startsWith("https://dashboard.apexkingdigital.com/unsubscribe?c=" + ID + "&t="));
  const t = url.split("&t=")[1];
  assert.strictEqual(verifyUnsubscribeToken(ID, t), true);
});

test("footer appended to html (before </body>) and text", () => {
  const url = unsubscribeUrl(ID);
  const out = appendUnsubscribeFooter("<html><body><p>Hi</p></body></html>", "Hi", url);
  assert.ok(out.html.includes("Unsubscribe</a>"));
  assert.ok(out.html.indexOf("Unsubscribe") < out.html.indexOf("</body>"));
  assert.ok(out.text.endsWith("Unsubscribe: " + url));
});

test("footer appended to html without </body>", () => {
  const url = unsubscribeUrl(ID);
  const out = appendUnsubscribeFooter("<p>Hi</p>", "Hi", url);
  assert.ok(out.html.endsWith("</p>"));
  assert.ok(out.html.includes("Unsubscribe</a>"));
});

test("footer does not double-append", () => {
  const url = unsubscribeUrl(ID);
  const once = appendUnsubscribeFooter("<p>Hi</p>", "Hi", url);
  const twice = appendUnsubscribeFooter(once.html, once.text, url);
  assert.strictEqual(twice.html, once.html);
  assert.strictEqual(twice.text, once.text);
});

test("opted-out customers excluded, reported as skipped", () => {
  const rows = [
    { id: "1", name: "A", email: "a@example.com", email_opt_out: false },
    { id: "2", name: "B", email: "b@example.com", email_opt_out: true },
    { id: "3", name: "C", email: "c@example.com", email_opt_out: false },
  ];
  const { recipients, skipped } = partitionBroadcastRecipients(rows);
  assert.deepStrictEqual(recipients.map((r) => r.email), ["a@example.com", "c@example.com"]);
  assert.strictEqual(skipped.length, 1);
  assert.strictEqual(skipped[0].reason, "opted out");
  assert.strictEqual(skipped[0].email, "b@example.com");
});

test("duplicate row sharing an opted-out email is also skipped", () => {
  const rows = [
    { id: "1", name: "A", email: "same@example.com", email_opt_out: false },
    { id: "2", name: "A2", email: "Same@Example.com", email_opt_out: true },
  ];
  const { recipients, skipped } = partitionBroadcastRecipients(rows);
  assert.strictEqual(recipients.length, 0);
  assert.strictEqual(skipped.length, 2);
  assert.ok(skipped.every((s) => s.reason === "opted out"));
});

test("invalid and duplicate emails still skipped as before", () => {
  const rows = [
    { id: "1", name: "A", email: "a@example.com", email_opt_out: false },
    { id: "2", name: "B", email: "not-an-email", email_opt_out: false },
    { id: "3", name: "C", email: "A@example.com", email_opt_out: false },
  ];
  const { recipients, skipped } = partitionBroadcastRecipients(rows);
  assert.strictEqual(recipients.length, 1);
  assert.deepStrictEqual(skipped.map((s) => s.reason), ["invalid email", "duplicate email"]);
});
