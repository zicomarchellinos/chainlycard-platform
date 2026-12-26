"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../src/cards");

test("luhn: generated demo numbers are valid, tampered numbers are not", () => {
  for (const kind of C.KINDS) {
    const n = C.generateCardNumber(kind);
    assert.equal(n.length, 16);
    assert.ok(n.startsWith(C.BINS[kind]));
    assert.equal(C.isLuhnValid(n), true, n);
    const bad = n.slice(0, 15) + String((Number(n[15]) + 1) % 10);
    assert.equal(C.isLuhnValid(bad), false);
  }
  assert.equal(C.isLuhnValid("1234"), false);
  assert.equal(C.maskNumber("5399001234567890"), "•••• •••• •••• 7890");
  assert.match(C.generateCvv(() => 0.042), /^042$/);
  assert.equal(C.expiryFrom(new Date("2026-12-26T00:00:00Z")), "12/30");
});

test("pin/cvv hashing: sha256 stored, djb2 only legacy-compat", () => {
  assert.notEqual(C.hashPin("CRD-1", "123456"), "123456");
  assert.equal(C.hashPin("CRD-1", "123456"), C.hashPin("CRD-1", "123456"));
  assert.notEqual(C.hashPin("CRD-1", "123456"), C.hashPin("CRD-2", "123456")); // salted by card id
  assert.notEqual(C.hashCvv("CRD-1", "042"), "042");
  assert.equal(typeof C.djb2("123456"), "number");
  assert.throws(() => C.validatePin("12345"), /6 digit/);
  assert.equal(C.validatePin("123456"), "123456");
});

test("tracking steps advance in order and stop at delivered", () => {
  let s = "requested"; const seen = [s];
  while ((s = C.nextTrackingStep(s))) seen.push(s);
  assert.deepEqual(seen, C.TRACKING_STEPS);
  assert.equal(C.nextTrackingStep("delivered"), null);
  assert.throws(() => C.nextTrackingStep("hilang"), /tidak dikenal/);
});

test("assertPayable: frozen/inactive/toggle/daily-limit gates", () => {
  const base = { status: "active", dailyLimit: 1_000_000, onlineEnabled: true,
    atmEnabled: false, contactlessEnabled: true, internationalEnabled: false };
  assert.equal(C.assertPayable(base, { amount: 100_000, channel: "online" }), 100_000);
  assert.throws(() => C.assertPayable({ ...base, status: "frozen" }, { amount: 1 }),
    (e) => e.status === 409);
  assert.throws(() => C.assertPayable({ ...base, status: "in_transit" }, { amount: 1 }),
    (e) => e.status === 409);
  assert.throws(() => C.assertPayable(base, { amount: 1, channel: "atm" }),
    (e) => e.status === 403);
  assert.throws(() => C.assertPayable(base,
    { amount: 200_000, channel: "online", spentToday: 900_000 }), (e) => e.status === 402);
  // dailyLimit 0 = no daily cap
  assert.equal(C.assertPayable({ ...base, dailyLimit: 0 },
    { amount: 99_000_000, spentToday: 99_000_000 }), 99_000_000);
});

test("computeBill: minimum payment is max(Rp50rb, 5%), capped at total due", () => {
  assert.deepEqual(
    (({ totalDue, minimumPayment, available }) => ({ totalDue, minimumPayment, available }))(
      C.computeBill({ creditLimit: 10_000_000, creditUsed: 0 })),
    { totalDue: 0, minimumPayment: 0, available: 10_000_000 });
  assert.equal(C.computeBill({ creditLimit: 10_000_000, creditUsed: 400_000 }).minimumPayment, 50_000);
  assert.equal(C.computeBill({ creditLimit: 10_000_000, creditUsed: 4_000_000 }).minimumPayment, 200_000);
  assert.equal(C.computeBill({ creditLimit: 10_000_000, creditUsed: 30_000 }).minimumPayment, 30_000);
});

test("parseSettings validates limits/toggles", () => {
  assert.deepEqual(C.parseSettings({ dailyLimit: 250_000, onlineEnabled: false, junk: 1 }),
    { dailyLimit: 250_000, onlineEnabled: false });
  assert.throws(() => C.parseSettings({ dailyLimit: -1 }), /dailyLimit/);
  assert.throws(() => C.parseSettings({ onlineEnabled: "yes" }), /boolean/);
  assert.throws(() => C.parseSettings({}), /tidak ada/);
});
