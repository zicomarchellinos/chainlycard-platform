"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { server } = require("../server");
const C = require("../src/cards");

let base, token;
const cards = {}; // debitVirtual, debitPhysical, creditVirtual, creditPhysical
test.before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

async function call(method, path, body, auth = true) {
  const res = await fetch(base + path, { method,
    headers: { "content-type": "application/json",
      ...(auth && token ? { authorization: "Bearer " + token } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() };
}

test("health + login demo + clean start: no seed cards/transactions, gates off", async () => {
  assert.deepEqual((await call("GET", "/api/health", null, false)).data,
    { ok: true, app: "chainlycard" });
  assert.equal((await call("POST", "/api/auth/login",
    { email: "chainly@chainly.id", password: "salah" }, false)).status, 401);
  const ok = await call("POST", "/api/auth/login",
    { email: "chainly@chainly.id", password: "chainly-demo" }, false);
  assert.equal(ok.status, 200);
  token = ok.data.token; assert.ok(token);
  const me = await call("GET", "/api/me");
  assert.equal(me.data.user.bankBalance, 0);
  assert.deepEqual(me.data.profile, { bankLinked: false, bankAccountRef: "CB-8808001234",
    bankBalance: 0, financeApproved: false, financeLimit: 0 });
  assert.deepEqual((await call("GET", "/api/cards")).data.cards, []);
  assert.deepEqual((await call("GET", "/api/transactions")).data.transactions, []);
  assert.equal((await fetch(base + "/api/cards")).status, 401);
});

test("gates: debit needs bankLinked, credit needs financeApproved+limit", async () => {
  assert.equal((await call("POST", "/api/cards/debit/virtual", {})).status, 403);
  assert.equal((await call("POST", "/api/cards/credit/virtual", {})).status, 403);
  // bank linked (ChainlyBank) with demo balance; finance still not approved
  const prof = await call("POST", "/api/profile", { bankLinked: true, bankBalance: 2_000_000 });
  await call("POST", "/api/security/toggle", { enabled: false }); // legacy pay flows; Chainly Secure default ON is covered in secure.test.js
  assert.equal(prof.data.profile.bankLinked, true);
  assert.equal((await call("POST", "/api/cards/credit/physical", {})).status, 403);
});

test("issue debit virtual + physical; number/CVV once, masked afterwards", async () => {
  const v = await call("POST", "/api/cards/debit/virtual", {});
  assert.equal(v.status, 201);
  assert.equal(C.isLuhnValid(v.data.cardNumber), true);
  assert.match(v.data.cvv, /^\d{3}$/);
  assert.equal(v.data.card.status, "active");
  assert.equal(v.data.card.cvv, "***");
  cards.debitVirtual = v.data.card;
  const list = await call("GET", "/api/cards");
  assert.equal(JSON.stringify(list.data).includes(v.data.cardNumber), false);

  const p = await call("POST", "/api/cards/issue", { kind: "debit", form: "physical" });
  assert.equal(p.status, 201);
  assert.equal(p.data.card.status, "in_transit");
  assert.equal(p.data.card.tracking.step, "requested");
  assert.match(p.data.card.tracking.code, /^CC-TRK-/);
  cards.debitPhysical = p.data.card;
});

test("physical tracking advance -> delivered -> activate with PIN; pay blocked before", async () => {
  const id = cards.debitPhysical.id;
  assert.equal((await call("POST", `/api/cards/${id}/pay`,
    { amount: 10_000, merchant: "X", ref: "EARLY-1" })).status, 409);
  assert.equal((await call("POST", `/api/cards/${id}/activate`, { pin: "123456" })).status, 409);
  const steps = [];
  for (let i = 0; i < 4; i++) {
    const r = await call("POST", `/api/cards/${id}/tracking/advance`, {});
    assert.equal(r.status, 200);
    steps.push(r.data.card.tracking.step);
  }
  assert.deepEqual(steps, ["printing", "shipped", "out_for_delivery", "delivered"]);
  assert.equal((await call("POST", `/api/cards/${id}/tracking/advance`, {})).status, 409);
  assert.equal((await call("POST", `/api/cards/${id}/activate`, { pin: "123" })).status, 400);
  const act = await call("POST", `/api/cards/${id}/activate`, { pin: "123456" });
  assert.equal(act.data.card.status, "active");
  assert.equal(act.data.card.hasPin, true);
  cards.debitPhysical = act.data.card;
});

test("issue credit virtual + physical after finance approval; limit from financeLimit", async () => {
  await call("PATCH", "/api/profile", { financeApproved: true, financeLimit: 5_000_000 });
  const v = await call("POST", "/api/cards/credit/virtual", {});
  assert.equal(v.status, 201);
  assert.equal(v.data.card.creditLimit, 5_000_000);
  assert.equal(v.data.card.creditUsed, 0);
  assert.equal(v.data.card.availableCredit, 5_000_000);
  cards.creditVirtual = v.data.card;
  const p = await call("POST", "/api/cards/credit/physical", {});
  assert.equal(p.status, 201);
  assert.equal(p.data.card.status, "in_transit");
  cards.creditPhysical = p.data.card;
  assert.equal((await call("GET", "/api/cards")).data.cards.length, 4); // all 4 types
});

test("pay debit exact + idempotent replay; insufficient rejected, balance unchanged", async () => {
  const id = cards.debitVirtual.id;
  const pay = await call("POST", `/api/cards/${id}/pay`,
    { amount: 750_000, merchant: "ChainlyMarketplace", channel: "online", ref: "MKT-1001" });
  assert.equal(pay.status, 200);
  assert.equal(pay.data.bankBalance, 1_250_000); // 2.000.000 - 750.000 exact
  assert.equal(pay.data.transaction.status, "approved");
  const replay = await call("POST", `/api/cards/${id}/pay`,
    { amount: 750_000, merchant: "ChainlyMarketplace", channel: "online", ref: "MKT-1001" });
  assert.equal(replay.data.idempotent, true);
  assert.equal(replay.data.transaction.id, pay.data.transaction.id);
  assert.equal(replay.data.bankBalance, 1_250_000);
  const over = await call("POST", `/api/cards/${id}/pay`,
    { amount: 1_250_001, merchant: "X", ref: "MKT-1002" });
  assert.equal(over.status, 402);
  assert.equal((await call("GET", "/api/me")).data.user.bankBalance, 1_250_000);
});

test("pay credit exact; over-limit rejected; frozen rejected then unfreeze works", async () => {
  const id = cards.creditVirtual.id;
  const pay = await call("POST", `/api/cards/${id}/pay`,
    { amount: 1_200_000, merchant: "ChainlyMarketplace", ref: "MKT-2001" });
  assert.equal(pay.status, 200);
  assert.equal(pay.data.card.creditUsed, 1_200_000);
  assert.equal(pay.data.card.availableCredit, 3_800_000);
  assert.equal(pay.data.bankBalance, 1_250_000); // credit does not touch bank balance
  assert.equal((await call("POST", `/api/cards/${id}/pay`,
    { amount: 3_800_001, merchant: "X", ref: "MKT-2002" })).status, 402);

  const frozen = await call("POST", `/api/cards/${id}/freeze`, {});
  assert.equal(frozen.data.card.status, "frozen");
  assert.equal((await call("POST", `/api/cards/${id}/pay`,
    { amount: 10_000, merchant: "X", ref: "MKT-2003" })).status, 409);
  // idempotent replay of an approved tx still returns it while frozen
  const replay = await call("POST", `/api/cards/${id}/pay`,
    { amount: 1_200_000, merchant: "ChainlyMarketplace", ref: "MKT-2001" });
  assert.equal(replay.data.idempotent, true);
  assert.equal((await call("POST", `/api/cards/${id}/unfreeze`, {})).data.card.status, "active");
});

test("settings: daily limit + channel toggles enforced; regenerate virtual only", async () => {
  const id = cards.debitVirtual.id;
  const s = await call("PATCH", `/api/cards/${id}/settings`,
    { dailyLimit: 800_000, internationalEnabled: false });
  assert.equal(s.data.card.dailyLimit, 800_000);
  // already spent 750rb today -> +100rb exceeds the 800rb daily cap
  assert.equal((await call("POST", `/api/cards/${id}/pay`,
    { amount: 100_000, merchant: "X", ref: "MKT-1003" })).status, 402);
  assert.equal((await call("POST", `/api/cards/${id}/pay`,
    { amount: 10_000, merchant: "X", channel: "international", ref: "MKT-1004" })).status, 403);
  await call("PATCH", `/api/cards/${id}/settings`, { dailyLimit: 5_000_000 });

  const regen = await call("POST", `/api/cards/${id}/regenerate`, {});
  assert.equal(regen.status, 200);
  assert.equal(C.isLuhnValid(regen.data.cardNumber), true);
  assert.match(regen.data.cvv, /^\d{3}$/);
  assert.equal(regen.data.card.maskedNumber, C.maskNumber(regen.data.cardNumber));
  assert.equal(regen.data.card.cvv, "***");
  assert.equal((await call("POST",
    `/api/cards/${cards.debitPhysical.id}/regenerate`, {})).status, 409);
});

test("credit bill + pay bill exact (partial then full), idempotent bill ref", async () => {
  const id = cards.creditVirtual.id;
  const bill = await call("GET", `/api/cards/${id}/bill`);
  assert.equal(bill.data.totalDue, 1_200_000);
  assert.equal(bill.data.minimumPayment, 60_000); // 5% of 1,2jt
  assert.ok(bill.data.cards[0].dueDate);
  const part = await call("POST", "/api/bill/pay",
    { cardId: id, amount: 200_000, ref: "BILL-1" });
  assert.equal(part.status, 200);
  assert.equal(part.data.bankBalance, 1_050_000);
  assert.equal(part.data.bill.totalDue, 1_000_000);
  const replay = await call("POST", "/api/bill/pay",
    { cardId: id, amount: 200_000, ref: "BILL-1" });
  assert.equal(replay.data.idempotent, true);
  assert.equal((await call("GET", "/api/me")).data.user.bankBalance, 1_050_000);
  assert.equal((await call("POST", "/api/bill/pay",
    { cardId: id, amount: 1_000_001, ref: "BILL-2" })).status, 400);
  const full = await call("POST", `/api/cards/${id}/bill/pay`, { ref: "BILL-3" });
  assert.equal(full.data.bill.totalDue, 0);
  assert.equal(full.data.bankBalance, 50_000);
  assert.equal((await call("POST", "/api/bill/pay", { cardId: id })).status, 409);
});

test("transactions list + dispute opens once, no auto-refund", async () => {
  const txs = await call("GET", "/api/transactions");
  assert.ok(txs.data.transactions.length >= 4);
  const purchase = txs.data.transactions.find((t) => t.ref === "MKT-1001");
  const byCard = await call("GET", `/api/cards/${cards.debitVirtual.id}/transactions`);
  assert.ok(byCard.data.transactions.every((t) => t.cardId === cards.debitVirtual.id));
  const balBefore = (await call("GET", "/api/me")).data.user.bankBalance;
  const d = await call("POST", `/api/transactions/${purchase.id}/dispute`,
    { reason: "tidak_dikenal" });
  assert.equal(d.status, 200);
  assert.equal(d.data.transaction.status, "disputed");
  assert.equal(d.data.transaction.disputeStatus, "open");
  assert.equal((await call("GET", "/api/me")).data.user.bankBalance, balBefore);
  assert.equal((await call("POST", `/api/transactions/${purchase.id}/dispute`,
    { reason: "lagi" })).status, 409);
  assert.ok((await call("GET", "/api/notifications")).data.notifications.length >= 3);
});
