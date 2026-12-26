"use strict";
/** Pure points logic for ChainlyCard (demo/fiktif).
 *  Earn: debit 1 poin/Rp10.000, kredit 1 poin/Rp5.000, kategori Belanja 2x.
 *  Tukar: 100 poin = Rp1.000 (saldo ChainlyBank / ChainlyPay / potong tagihan),
 *  min 500 poin kelipatan 100. Poin kedaluwarsa 12 bulan (FIFO lots).
 *  Tier dari total poin terkumpul: Silver <5.000, Gold >=5.000, Platinum >=20.000. */
const POINTS_RATE_IDR = 10; // 1 poin = Rp10
const REDEEM_MIN = 500;
const REDEEM_STEP = 100;
const SEND_MIN = 100;
const CATALOG = {
  bank:   { custom: true },
  pay:    { custom: true },
  bill:   { custom: true },
  market: { cost: 2500 },  // voucher ChainlyMarketplace Rp25.000
  global: { cost: 8000 },  // voucher ChainlyGlobal US$5
  prime:  { cost: 8000 },  // diskon ChainlyPrime US$5
  miles:  { cost: 1000 },  // 100 Chainly Miles (demo)
};
function fail(msg, code = 400) { const e = new Error(msg); e.status = code; throw e; }

function pointsForTx(tx) {
  if (!tx || !(tx.amount > 0) || tx.status !== "success") return 0;
  if (["Tagihan", "Verifikasi kartu"].includes(tx.category || "")) return 0;
  const base = Math.floor(tx.amount / (tx.kind === "credit" ? 5000 : 10000));
  return base * (/belanja/i.test(tx.category || "") ? 2 : 1);
}
function tierFor(lifetime) {
  if (lifetime >= 20000) return { name: "Platinum", next: null, need: 0 };
  if (lifetime >= 5000) return { name: "Gold", next: "Platinum", need: 20000 - lifetime };
  return { name: "Silver", next: "Gold", need: 5000 - lifetime };
}
function redeemQuote(kind, amountPts) {
  const opt = CATALOG[kind];
  if (!opt) fail(`jenis tukar tidak dikenal: ${kind}`);
  const points = opt.cost || Math.floor(amountPts || 0);
  if (!opt.cost) {
    if (points < REDEEM_MIN) fail(`minimal tukar ${REDEEM_MIN} poin`);
    if (points % REDEEM_STEP !== 0) fail(`jumlah harus kelipatan ${REDEEM_STEP} poin`);
  }
  return { kind, points, idr: points * POINTS_RATE_IDR };
}
function spendLots(lots, amount) {
  let cut = amount;
  const out = lots.map((l) => ({ ...l }));
  for (const l of out) {
    if (cut <= 0) break;
    const take = Math.min(l.remaining || 0, cut);
    l.remaining -= take; cut -= take;
  }
  if (cut > 0) fail("poin tidak cukup");
  return out.filter((l) => (l.remaining || 0) > 0);
}
function expireLots(lots, now = Date.now()) {
  let expired = 0;
  const out = lots.map((l) => {
    if (l.remaining > 0 && l.expiresAt && new Date(l.expiresAt).getTime() < now) {
      expired += l.remaining;
      return { ...l, remaining: 0 };
    }
    return { ...l };
  }).filter((l) => (l.remaining || 0) > 0);
  return { lots: out, expired };
}
module.exports = { POINTS_RATE_IDR, REDEEM_MIN, SEND_MIN, CATALOG,
  pointsForTx, tierFor, redeemQuote, spendLots, expireLots };
