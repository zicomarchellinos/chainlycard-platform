"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const P = require("../src/points");

test("earn: kredit Belanja 2x, debit biasa, tagihan nol", () => {
  assert.equal(P.pointsForTx({ kind: "credit", category: "Belanja", amount: 250000, status: "success" }), 100);
  assert.equal(P.pointsForTx({ kind: "debit", category: "Makanan", amount: 100000, status: "success" }), 10);
  assert.equal(P.pointsForTx({ kind: "credit", category: "Tagihan", amount: -300000, status: "success" }), 0);
  assert.equal(P.pointsForTx({ kind: "credit", category: "Belanja luar negeri", amount: 100000, status: "success" }), 40);
});
test("redeem quote: 100 poin = Rp1.000, min & kelipatan", () => {
  assert.deepEqual(P.redeemQuote("bank", 1000), { kind: "bank", points: 1000, idr: 10000 });
  assert.deepEqual(P.redeemQuote("pay", 500), { kind: "pay", points: 500, idr: 5000 });
  assert.throws(() => P.redeemQuote("bank", 400), /minimal/);
  assert.throws(() => P.redeemQuote("bank", 550), /kelipatan/);
  assert.equal(P.redeemQuote("global").points, 8000);
});
test("tier Silver/Gold/Platinum", () => {
  assert.equal(P.tierFor(0).name, "Silver");
  assert.equal(P.tierFor(5000).name, "Gold");
  assert.equal(P.tierFor(20000).name, "Platinum");
});
test("spend FIFO + expire lots", () => {
  const lots = [{ remaining: 300 }, { remaining: 500 }];
  assert.deepEqual(P.spendLots(lots, 400), [{ remaining: 400 }]);
  assert.throws(() => P.spendLots(lots, 900), /tidak cukup/);
  const old = [{ remaining: 700, expiresAt: new Date(Date.now() - 86400000).toISOString() },
               { remaining: 100, expiresAt: new Date(Date.now() + 86400000).toISOString() }];
  const r = P.expireLots(old);
  assert.equal(r.expired, 700);
  assert.equal(r.lots.length, 1);
});
