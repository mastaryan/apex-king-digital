"use strict";
const assert = require("assert");
const { lionCreditsFor, pickUsaBouquets, credsFromLionResponse, genUsername, pickPackage, pickVods, LION_SERVER, lionBase, lionConfigured } = require("../db/mrtv-lion");
const { computeLedger } = require("../db/mrtv-ledger");

assert.strictEqual(LION_SERVER, "http://line.liondnscloud.ru");
delete process.env.LION_API_BASE;
assert.strictEqual(lionBase(), "https://lion2.bycdn.network/api/v1");
process.env.LION_API_BASE = "https://example.test/api/v9/";
assert.strictEqual(lionBase(), "https://example.test/api/v9");
delete process.env.LION_API_BASE;
delete process.env.LION_API_KEY; delete process.env.LION_API_SECRET;
assert.strictEqual(lionConfigured(), false);
process.env.LION_API_KEY = "k"; assert.strictEqual(lionConfigured(), false);
process.env.LION_API_SECRET = "s"; assert.strictEqual(lionConfigured(), true);
delete process.env.LION_API_KEY; delete process.env.LION_API_SECRET;
assert.strictEqual(lionCreditsFor("yearly", 3), 3);
assert.strictEqual(lionCreditsFor("monthly", 3), 0.3);
assert.deepStrictEqual(pickUsaBouquets([{id:1,name:"LIVE TV - USA"},{id:2,name:"UK"},{id:3,name:"ADULT +18"}], false), [1]);
assert.deepStrictEqual(pickUsaBouquets({data:[{id:1,name:"US | SPORTS"},{id:3,name:"ADULTS"}]}, true), [1,3]);
assert.deepStrictEqual(credsFromLionResponse({data:{username:"u1",password:"p1",id:9}}), {username:"u1",password:"p1",id:9});
assert.strictEqual(credsFromLionResponse({data:{m3u_url:"http://x/get.php?username=u2&password=p2"}}).username, "u2");

// Ledger: old events default tvdeluxe; lion credits separate; telegram all Ryan.
const ev = (id, kind, payload, day) => ({ id, kind, payload, created_at: "2026-12-" + day + "T00:00:00Z", seq: Number(day) });
const { state } = computeLedger([
  ev("1","seed",{credits:13,lifetime_gross_c:0},"01"),
  ev("2","pack",{credits_added:12,cost_c:25000,panel:"lion"},"02"),
  ev("3","order",{gross_c:12500,net_c:12156,credits:3,panel:"lion",split:"ryan",source:"telegram"},"03"),
  ev("4","order",{gross_c:8000,net_c:7780,credits:12},"04"),
  ev("5","credit_use",{credits:0.1,panel:"lion"},"05"),
]);
assert.strictEqual(state.credits, 1);          // 13 - 12 tvdeluxe
assert.strictEqual(state.lionCredits, 8.9);    // 12 - 3 - 0.1
assert.strictEqual(state.markOwedC, -12500 + 3890); // pack half out, telegram $0, normal half
assert.strictEqual(state.ryanOwedC, -12500 + 12156 + 3890);
const u = genUsername(); assert.ok(u.length >= 8 && u.length <= 25 && !/\s/.test(u));
assert.strictEqual(pickPackage([{id:5,name:"1 YEAR",credits:"1"},{id:6,name:"1 MONTH",credits:"0.1"}], "yearly"), 5);
assert.strictEqual(pickPackage([{id:5,name:"1 YEAR"},{id:6,name:"1 MONTH"}], "monthly"), 6);
assert.deepStrictEqual(pickVods([{id:1,name:"VOD - MOVIES"},{id:2,name:"VOD - ADULT +18"}], false), [1]);
assert.deepStrictEqual(pickVods([{id:1,name:"VOD - MOVIES"},{id:2,name:"VOD - ADULT +18"}], true), [1,2]);
console.log("mrtv-lion tests passed");
