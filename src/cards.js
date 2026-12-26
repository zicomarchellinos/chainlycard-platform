"use strict";
/** Pure card logic for ChainlyCard (demo/fiktif). No dependencies, integer rupiah.
 *  Card numbers are fictional demo numbers (Luhn-valid so forms accept them,
 *  but the BINs below are not issued by any real scheme/bank). */
const crypto = require("node:crypto");

const KINDS = ["debit", "credit"];        // debit = ChainlyBank, credit = ChainlyFinance
const FORMS = ["virtual", "physical"];
const CHANNELS = ["online", "pos", "contactless", "atm", "international"];
// Demo BINs (first 6 digits). Fictional — not a real issuer identification number.
const BINS = { debit: "539900", credit: "529900" }; // Mastercard-range demo BINs (51-55), fictional
const TRACKING_STEPS = ["requested", "printing", "shipped", "out_for_delivery", "delivered"];
const DISPUTE_REASONS = ["tidak_dikenal", "nominal_salah", "barang_tidak_diterima",
  "transaksi_ganda", "lainnya"];
const DEFAULT_DAILY_LIMIT = 5_000_000;
const BILL_MIN_FLOOR = 50_000;            // minimum payment floor (demo)
const BILL_MIN_RATE = 0.05;               // ...or 5% of the bill, whichever is larger

function fail(msg, code = 400) { const e = new Error(msg); e.status = code; throw e; }
function posInt(v, name) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) fail(`${name} harus angka positif`);
  return n;
}

/** Luhn check digit for a digit string without its final digit. */
function luhnCheckDigit(partial) {
  let sum = 0;
  for (let i = 0; i < partial.length; i++) {
    let d = Number(partial[partial.length - 1 - i]);
    if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; } // positions doubled once check digit appended
    sum += d;
  }
  return String((10 - (sum % 10)) % 10);
}
function isLuhnValid(number) {
  const s = String(number || "").replace(/[\s-]/g, "");
  if (!/^\d{13,19}$/.test(s)) return false;
  return luhnCheckDigit(s.slice(0, -1)) === s.slice(-1);
}
/** 16-digit Luhn-valid demo number. `rand` injectable for deterministic tests. */
function generateCardNumber(kind, rand = Math.random) {
  if (!KINDS.includes(kind)) fail(`kind harus salah satu: ${KINDS.join(", ")}`);
  let body = BINS[kind];
  while (body.length < 15) body += String(Math.floor(rand() * 10));
  return body + luhnCheckDigit(body);
}
const maskNumber = (number) => {
  const s = String(number || "").replace(/\D/g, "");
  return s.length >= 4 ? `•••• •••• •••• ${s.slice(-4)}` : "••••";
};
const generateCvv = (rand = Math.random) =>
  String(Math.floor(rand() * 1000)).padStart(3, "0");
/** Expiry MM/YY, `years` from `from` (default 4 years). */
function expiryFrom(from = new Date(), years = 4) {
  const d = new Date(from); d.setFullYear(d.getFullYear() + years);
  return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getFullYear()).slice(-2)}`;
}

/* --- Secret hashing -------------------------------------------------------
 * Backend stores ONLY sha256 hashes of PIN and CVV (salted with the card id),
 * never the plaintext. The live frontend demo historically used a djb2 hash
 * for the PIN in same-browser localStorage; djb2 is NOT a security hash and
 * is kept here only so old demo data can be recognised/verified during a
 * migration — new PINs are always stored as sha256 (see hashPin). */
const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
function djb2(str) { // legacy frontend-demo compatibility only, do not use for storage
  let h = 5381;
  for (const c of String(str)) h = ((h << 5) + h + c.charCodeAt(0)) >>> 0;
  return h;
}
const hashPin = (cardId, pin) => sha256(`pin:${cardId}:${pin}`);
const hashCvv = (cardId, cvv) => sha256(`cvv:${cardId}:${cvv}`);
const hashNumber = (number) => sha256(`pan:${String(number).replace(/\D/g, "")}`);
function validatePin(pin) {
  if (!/^\d{6}$/.test(String(pin || ""))) fail("PIN harus 6 digit angka");
  return String(pin);
}

function nextTrackingStep(step) {
  const i = TRACKING_STEPS.indexOf(step);
  if (i < 0) fail(`tracking step tidak dikenal: ${step}`);
  return i >= TRACKING_STEPS.length - 1 ? null : TRACKING_STEPS[i + 1];
}

const TOGGLE_FOR_CHANNEL = { online: "onlineEnabled", contactless: "contactlessEnabled",
  atm: "atmEnabled", international: "internationalEnabled" }; // pos: no toggle

/** Pure payment gate check. Throws with HTTP-ish status; returns nothing if OK.
 *  `spentToday` = sum of today's approved purchases on this card (daily limit).
 *  Balance/limit sufficiency is checked by the store inside its transaction. */
function assertPayable(card, { amount, channel = "online", spentToday = 0 } = {}) {
  amount = posInt(amount, "amount");
  if (!CHANNELS.includes(channel)) fail(`channel harus salah satu: ${CHANNELS.join(", ")}`);
  if (card.status === "frozen") fail("kartu dibekukan (frozen) — transaksi ditolak", 409);
  if (card.status !== "active")
    fail(`kartu belum aktif (status: ${card.status}) — transaksi ditolak`, 409);
  const toggle = TOGGLE_FOR_CHANNEL[channel];
  if (toggle && card[toggle] === false)
    fail(`transaksi ${channel} dimatikan di pengaturan kartu`, 403);
  if (card.dailyLimit > 0 && spentToday + amount > card.dailyLimit)
    fail(`melebihi limit harian Rp${card.dailyLimit.toLocaleString("id-ID")}`, 402);
  return amount;
}

/** Credit-card bill summary from used/limit. Due date: 21 days from `now` (demo cycle). */
function computeBill({ creditLimit = 0, creditUsed = 0 } = {}, now = new Date()) {
  const totalDue = Math.max(0, Math.round(creditUsed));
  const minimumPayment = totalDue === 0 ? 0
    : Math.min(totalDue, Math.max(BILL_MIN_FLOOR, Math.ceil(totalDue * BILL_MIN_RATE)));
  const due = new Date(now); due.setDate(due.getDate() + 21);
  return { creditLimit, creditUsed: totalDue, available: Math.max(0, creditLimit - totalDue),
    totalDue, minimumPayment, dueDate: due.toISOString().slice(0, 10) };
}

/** Validate/normalise a settings patch (limits + toggles). Unknown keys ignored. */
function parseSettings(input = {}) {
  const out = {};
  if (input.dailyLimit != null) {
    const n = Math.round(Number(input.dailyLimit));
    if (!Number.isFinite(n) || n < 0) fail("dailyLimit harus angka >= 0 (0 = tanpa limit harian)");
    out.dailyLimit = n;
  }
  for (const k of ["onlineEnabled", "atmEnabled", "contactlessEnabled", "internationalEnabled"])
    if (input[k] != null) {
      if (typeof input[k] !== "boolean") fail(`${k} harus boolean`);
      out[k] = input[k];
    }
  if (!Object.keys(out).length) fail("tidak ada pengaturan yang diubah");
  return out;
}

const CUSTOM_GALLERY = ["natal", "jakarta", "gunung", "laut", "abstrak", "batik"];
const CUSTOM_GRADS = ["biru", "ungu", "senja", "hutan", "hitam", "emas"];
const CUSTOM_PATTERNS = ["none", "dots", "waves", "stars", "batik"];
const REPRINT_FEE = 25000; // demo reprint fee for custom-design physical card
/** Validate/normalise a custom card design (photo dataURL / gallery / editor). */
function parseCustomDesign(input = {}) {
  const type = input.type;
  if (!["photo", "gallery", "editor"].includes(type))
    fail("type desain harus photo, gallery, atau editor");
  const out = { type };
  const clamp = (v, lo, hi, dflt) => {
    const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
  if (type === "photo") {
    if (typeof input.image !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(input.image))
      fail("image harus dataURL jpeg/png/webp");
    if (input.image.length > 300000) fail("foto terlalu besar (maks ~220KB terkompres)");
    out.image = input.image;
    out.zoom = clamp(input.zoom, 100, 260, 130);
    out.x = clamp(input.x, 0, 100, 50); out.y = clamp(input.y, 0, 100, 50);
    out.brightness = clamp(input.brightness, 45, 130, 100);
    if (input.avgLum != null) out.avgLum = clamp(input.avgLum, 0, 255, 0);
  }
  if (type === "gallery") {
    if (!CUSTOM_GALLERY.includes(input.gallery)) fail(`gallery harus salah satu: ${CUSTOM_GALLERY.join(", ")}`);
    out.gallery = input.gallery;
  }
  if (type === "editor") {
    out.grad = CUSTOM_GRADS.includes(input.grad) ? input.grad : "biru";
    out.pattern = CUSTOM_PATTERNS.includes(input.pattern) ? input.pattern : "none";
    out.sticker = String(input.sticker || "").slice(0, 4);
  }
  out.nameStyle = ["normal", "caps", "script"].includes(input.nameStyle) ? input.nameStyle : "normal";
  out.updatedAt = new Date().toISOString();
  return out;
}

module.exports = { KINDS, FORMS, CHANNELS, BINS, TRACKING_STEPS, DISPUTE_REASONS,
  CUSTOM_GALLERY, CUSTOM_GRADS, CUSTOM_PATTERNS, REPRINT_FEE, parseCustomDesign,
  DEFAULT_DAILY_LIMIT, BILL_MIN_FLOOR, BILL_MIN_RATE, fail, posInt,
  luhnCheckDigit, isLuhnValid, generateCardNumber, maskNumber, generateCvv, expiryFrom,
  sha256, djb2, hashPin, hashCvv, hashNumber, validatePin,
  nextTrackingStep, assertPayable, computeBill, parseSettings };
