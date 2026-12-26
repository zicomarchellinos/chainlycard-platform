"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDb } = require("../src/db");
const C = require("../src/cards");

test("store: clean start, gates block issue, CVV/number not stored in views", () => {
  const s = createDb();
  const u = s.login("chainly@chainly.id", "chainly-demo");
  assert.deepEqual(s.listCards(u.id), []);
  assert.deepEqual(s.listTransactions(u.id), []);
  assert.deepEqual(s.getProfile(u.id), { bankLinked: false, bankAccountRef: "CB-8808001234",
    bankBalance: 0, financeApproved: false, financeLimit: 0 });
  assert.throws(() => s.issueCard(u.id, { kind: "debit", form: "virtual" }),
    (e) => e.status === 403);
  assert.throws(() => s.issueCard(u.id, { kind: "credit", form: "virtual" }),
    (e) => e.status === 403);
  // financeApproved without a limit still blocks credit
  s.updateProfile(u.id, { financeApproved: true, financeLimit: 0 });
  assert.throws(() => s.issueCard(u.id, { kind: "credit", form: "physical" }),
    (e) => e.status === 403);

  s.updateProfile(u.id, { bankLinked: true, bankBalance: 1_000_000 });
  const issued = s.issueCard(u.id, { kind: "debit", form: "virtual" });
  assert.equal(C.isLuhnValid(issued.cardNumber), true);
  assert.match(issued.cvv, /^\d{3}$/);
  const view = s.getCard(u.id, issued.card.id);
  assert.equal(view.cvv, "***");
  assert.equal(view.maskedNumber.endsWith(issued.cardNumber.slice(-4)), true);
  const serialized = JSON.stringify(s.listCards(u.id));
  assert.equal(serialized.includes(issued.cardNumber), false);
  assert.equal(serialized.includes(issued.cvv) && serialized.includes('"cvv":"' + issued.cvv), false);
});

test("store: idempotency conflict and atomic insufficient payment", () => {
  const s = createDb();
  const u = s.login("chainly@chainly.id", "chainly-demo");
  s.updateProfile(u.id, { bankLinked: true, bankBalance: 300_000 });
  s.setSecureEnabled(u.id, false); // legacy flow: Chainly Secure off (default ON, tested in secure.test.js)
  const { card } = s.issueCard(u.id, { kind: "debit", form: "virtual" });
  const first = s.payWithCard(u.id, card.id,
    { amount: 120_000, merchant: "ChainlyMarketplace", ref: "ORDER-1" });
  assert.equal(first.bankBalance, 180_000);
  const replay = s.payWithCard(u.id, card.id,
    { amount: 120_000, merchant: "ChainlyMarketplace", ref: "ORDER-1" });
  assert.equal(replay.idempotent, true);
  assert.equal(replay.transaction.id, first.transaction.id);
  assert.equal(s.getUser(u.id).bankBalance, 180_000); // no double debit
  assert.throws(() => s.payWithCard(u.id, card.id,
    { amount: 121_000, merchant: "ChainlyMarketplace", ref: "ORDER-1" }),
    (e) => e.status === 409);
  assert.throws(() => s.payWithCard(u.id, card.id,
    { amount: 999_000, merchant: "X", ref: "ORDER-2" }), (e) => e.status === 402);
  assert.equal(s.getUser(u.id).bankBalance, 180_000); // unchanged after failure
  assert.equal(s.listTransactions(u.id).length, 1);
});

// Maks 1 debit + 1 kredit: duplikat ditolak, request bentuk lain boleh.
test("issue limit 1 debit + 1 credit, other form allowed", () => {
  const s = createDb();
  const u = s.login("chainly@chainly.id", "chainly-demo");
  s.updateProfile(u.id, { bankLinked: true, financeApproved: true, financeLimit: 5000000 });
  const d = s.issueCard(u.id, { kind: "debit", form: "virtual" });
  assert.ok(d.cardNumber.startsWith("5"));
  assert.throws(() => s.issueCard(u.id, { kind: "debit", form: "virtual" }), /sudah punya 1 kartu debit/);
  assert.ok(s.issueCard(u.id, { kind: "debit", form: "physical" }).card);
  assert.throws(() => s.issueCard(u.id, { kind: "debit", form: "physical" }), /sudah punya 1 kartu debit/);
  const c = s.issueCard(u.id, { kind: "credit", form: "virtual" });
  assert.ok(c.cardNumber.startsWith("5"));
  assert.throws(() => s.issueCard(u.id, { kind: "credit", form: "virtual" }), /sudah punya 1 kartu kredit/);
  assert.ok(s.issueCard(u.id, { kind: "credit", form: "physical" }).card);
});
