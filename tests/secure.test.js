"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDb } = require("../src/db");
const T = require("../src/totp");
const { server } = require("../server");

test("totp: RFC 4226/6238 known vectors + base32 roundtrip", () => {
  const key = Buffer.from("12345678901234567890", "ascii");
  assert.equal(T.hotp(key, 0), "755224");   // RFC 4226 Appendix D
  assert.equal(T.hotp(key, 1), "287082");
  assert.equal(T.hotp(key, 2), "359152");
  const secret = T.base32Encode(key);
  assert.equal(secret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.equal(T.totp(secret, 59000), "287082"); // RFC 6238 T=59 (94287082, 6-digit)
  assert.equal(T.totp(secret, 1111111109000, 8), "07081804"); // RFC 6238 SHA-1 vector
  assert.deepEqual(T.base32Decode(secret), key);
  assert.match(T.otpauthUri(secret, "demo@chainly.id"),
    /^otpauth:\/\/totp\/Chainly%20Secure:demo%40chainly\.id\?secret=GEZD.*&algorithm=SHA1&digits=6&period=30$/);
  const now = Date.now();
  const code = T.totp(secret, now);
  assert.ok(T.verifyTotp(secret, code, now) >= 0);
  assert.ok(T.verifyTotp(secret, T.totp(secret, now - 30000), now) >= 0); // ±1 window
  assert.equal(T.verifyTotp(secret, code === "000000" ? "111111" : "000000", now), -1);
  assert.equal(T.generateSecret().length, 32);
});

function seeded() {
  const s = createDb();
  const u = s.login("chainly@chainly.id", "chainly-demo");
  s.updateProfile(u.id, { bankLinked: true, bankBalance: 1_000_000,
    financeApproved: true, financeLimit: 5_000_000 });
  const debit = s.issueCard(u.id, { kind: "debit", form: "virtual" }).card;
  const credit = s.issueCard(u.id, { kind: "credit", form: "virtual" }).card;
  return { s, u, debit, credit };
}
const wrongCode = (secret) => {
  const good = [T.totp(secret, Date.now() - 30000), T.totp(secret), T.totp(secret, Date.now() + 30000)];
  return ["000000", "111111", "222222", "333333"].find((c) => !good.includes(c));
};

test("secure store: default ON, setup blocks pay until authenticator active", () => {
  const { s, u, debit } = seeded();
  const sec = s.getSecurity(u.id);
  assert.equal(sec.secureEnabled, true);
  assert.equal(sec.totpActive, false);
  assert.equal(JSON.stringify(sec).includes("secret"), false);
  assert.throws(() => s.payWithCard(u.id, debit.id,
    { amount: 100_000, merchant: "ChainlyMarketplace", ref: "S1" }),
    (e) => e.status === 403);
  assert.equal(s.getUser(u.id).bankBalance, 1_000_000); // no debit

  const setup = s.setupTotp(u.id);
  assert.match(setup.otpauthUri, /^otpauth:\/\/totp\//);
  assert.throws(() => s.verifyTotpSetup(u.id, wrongCode(setup.secret)),
    (e) => e.status === 401);
  assert.equal(s.getSecurity(u.id).totpActive, false);
  const done = s.verifyTotpSetup(u.id, T.totp(setup.secret));
  assert.equal(done.security.totpActive, true);
  assert.equal(done.backupCodes.length, 8);
  assert.equal(done.security.backupRemaining, 8);

  // no OTP -> rejected, no debit; wrong OTP -> attempts counted, no debit
  assert.throws(() => s.payWithCard(u.id, debit.id,
    { amount: 160_000, merchant: "ChainlyMarketplace", ref: "S2" }),
    (e) => e.status === 401);
  assert.throws(() => s.payWithCard(u.id, debit.id,
    { amount: 160_000, merchant: "ChainlyMarketplace", ref: "S3", otp: wrongCode(setup.secret) }),
    (e) => e.status === 401 && /sisa percobaan/.test(e.message));
  assert.equal(s.getUser(u.id).bankBalance, 1_000_000);

  // correct OTP -> exact debit
  const pay = s.payWithCard(u.id, debit.id,
    { amount: 160_000, merchant: "ChainlyMarketplace", ref: "S4", otp: T.totp(setup.secret) });
  assert.equal(pay.bankBalance, 840_000);

  // backup code works once only
  const bc = done.backupCodes[0];
  const pay2 = s.payWithCard(u.id, debit.id,
    { amount: 40_000, merchant: "ChainlyMarketplace", ref: "S5", backupCode: bc });
  assert.equal(pay2.bankBalance, 800_000);
  assert.equal(s.getSecurity(u.id).backupRemaining, 7);
  assert.throws(() => s.payWithCard(u.id, debit.id,
    { amount: 40_000, merchant: "ChainlyMarketplace", ref: "S6", backupCode: bc }),
    (e) => e.status === 401);
  assert.equal(s.getUser(u.id).bankBalance, 800_000);

  // history has success + failed entries
  const hist = s.getSecurity(u.id).history;
  assert.ok(hist.some((h) => h.result === "success"));
  assert.ok(hist.some((h) => h.result === "failed"));
});

test("secure store: 3 wrong OTP freezes online 15 min; toggle off bypasses", () => {
  const { s, u, debit, credit } = seeded();
  const setup = s.setupTotp(u.id);
  s.verifyTotpSetup(u.id, T.totp(setup.secret));
  for (let i = 0; i < 3; i++) {
    assert.throws(() => s.payWithCard(u.id, debit.id,
      { amount: 10_000, merchant: "X", ref: "F" + i, otp: wrongCode(setup.secret) }),
      (e) => e.status === (i === 2 ? 423 : 401));
  }
  const sec = s.getSecurity(u.id);
  assert.equal(sec.onlineFrozen, true);
  assert.ok(sec.onlineFrozenUntil > Date.now() + 14 * 60 * 1000);
  // even a correct OTP is rejected while frozen; no debit / no credit used
  assert.throws(() => s.payWithCard(u.id, credit.id,
    { amount: 10_000, merchant: "X", ref: "F9", otp: T.totp(setup.secret) }),
    (e) => e.status === 423);
  assert.equal(s.getUser(u.id).bankBalance, 1_000_000);
  assert.equal(s.getCard(u.id, credit.id).creditUsed, 0);

  // replace authenticator requires current code
  assert.throws(() => s.setupTotp(u.id, { currentCode: wrongCode(setup.secret) }),
    (e) => e.status === 401);
  const re = s.setupTotp(u.id, { currentCode: T.totp(setup.secret) });
  assert.notEqual(re.secret, setup.secret);

  // toggle off -> PIN/CVV-only path (no OTP needed)
  s.setSecureEnabled(u.id, false);
  const pay = s.payWithCard(u.id, debit.id,
    { amount: 50_000, merchant: "X", ref: "OFF1" });
  assert.equal(pay.bankBalance, 950_000);
});

test("secure API: setup/verify endpoints + pay requires otp", async () => {
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let token;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method,
      headers: { "content-type": "application/json",
        ...(token ? { authorization: "Bearer " + token } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json() };
  };
  try {
    token = (await call("POST", "/api/auth/login",
      { email: "chainly@chainly.id", password: "chainly-demo" })).data.token;
    await call("POST", "/api/profile", { bankLinked: true, bankBalance: 500_000 });
    const card = (await call("POST", "/api/cards/debit/virtual", {})).data.card;

    const sec0 = await call("GET", "/api/security");
    assert.equal(sec0.data.security.secureEnabled, true);
    assert.equal(sec0.data.security.totpActive, false);
    assert.equal((await call("POST", `/api/cards/${card.id}/pay`,
      { amount: 10_000, merchant: "X", ref: "A1" })).status, 403);

    const setup = await call("POST", "/api/security/totp/setup", {});
    assert.match(setup.data.otpauthUri, /^otpauth:\/\/totp\/Chainly%20Secure:/);
    assert.equal((await call("POST", "/api/security/totp/verify",
      { code: wrongCode(setup.data.secret) })).status, 401);
    const ver = await call("POST", "/api/security/totp/verify",
      { code: T.totp(setup.data.secret) });
    assert.equal(ver.status, 200);
    assert.equal(ver.data.backupCodes.length, 8);

    assert.equal((await call("POST", `/api/cards/${card.id}/pay`,
      { amount: 10_000, merchant: "X", ref: "A2" })).status, 401);
    const pay = await call("POST", `/api/cards/${card.id}/pay`,
      { amount: 10_000, merchant: "X", ref: "A3", otp: T.totp(setup.data.secret) });
    assert.equal(pay.status, 200);
    assert.equal(pay.data.bankBalance, 490_000);
  } finally { server.close(); }
});
