"use strict";
/** Chainly Secure — RFC 6238 TOTP (HMAC-SHA1, 30s period, 6 digits, ±1 window).
 *  Original Chainly branding; a 3-D Secure-style authenticator check for online
 *  card payments (demo/fiktif). No external dependencies. */
const crypto = require("node:crypto");

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const PERIOD = 30, DIGITS = 6;

function base32Encode(bytes) {
  let out = "", bits = 0, val = 0;
  for (const b of bytes) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const clean = String(str || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  const out = []; let bits = 0, val = 0;
  for (const ch of clean) {
    val = (val << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
/** 160-bit secret, base32 (32 chars) — same size authenticator apps expect. */
const generateSecret = () => base32Encode(crypto.randomBytes(20));

function otpauthUri(secret, account = "demo@chainly.id", issuer = "Chainly Secure") {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}` +
    `?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${PERIOD}`;
}

/** RFC 4226 HOTP over a raw key buffer; counter as 64-bit big-endian. */
function hotp(keyBytes, counter, digits = DIGITS) {
  const msg = Buffer.alloc(8);
  msg.writeUInt32BE(Math.floor(counter / 4294967296), 0);
  msg.writeUInt32BE(counter >>> 0, 4);
  const h = crypto.createHmac("sha1", keyBytes).update(msg).digest();
  const off = h[h.length - 1] & 15;
  const code = ((h[off] & 127) << 24) | ((h[off + 1] & 255) << 16) |
    ((h[off + 2] & 255) << 8) | (h[off + 3] & 255);
  return String(code % 10 ** digits).padStart(digits, "0");
}
const totp = (secret, atMs = Date.now(), digits = DIGITS) =>
  hotp(base32Decode(secret), Math.floor(atMs / (PERIOD * 1000)), digits);

/** Verify with ±1 step window. Returns matched step, or -1. Constant-time
 *  comparison per candidate. */
function verifyTotp(secret, code, atMs = Date.now()) {
  const clean = String(code || "").replace(/\s/g, "");
  if (!secret || !/^\d{6}$/.test(clean)) return -1;
  const step = Math.floor(atMs / (PERIOD * 1000));
  for (let d = -1; d <= 1; d++) {
    const cand = hotp(base32Decode(secret), step + d);
    if (crypto.timingSafeEqual(Buffer.from(cand), Buffer.from(clean))) return step + d;
  }
  return -1;
}

/* Backup codes: 8 one-time codes XXXX-XXXX, only sha256 hashes are stored. */
const BACKUP_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const normalizeBackup = (code) => String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const hashBackup = (code) =>
  crypto.createHash("sha256").update("chainlysecure-backup:" + normalizeBackup(code)).digest("hex");
function generateBackupCodes(n = 8) {
  const codes = [];
  for (let i = 0; i < n; i++) {
    const b = crypto.randomBytes(8);
    const s = Array.from(b).map((x) => BACKUP_CHARS[x % BACKUP_CHARS.length]).join("");
    codes.push(s.slice(0, 4) + "-" + s.slice(4));
  }
  return codes;
}
/** Index of the matching hash in `hashes`, or -1 (caller consumes it). */
function findBackup(hashes, code) {
  if (normalizeBackup(code).length !== 8) return -1;
  const h = Buffer.from(hashBackup(code));
  return (hashes || []).findIndex((x) => {
    const xb = Buffer.from(String(x));
    return xb.length === h.length && crypto.timingSafeEqual(xb, h);
  });
}

module.exports = { B32, PERIOD, DIGITS, base32Encode, base32Decode, generateSecret,
  otpauthUri, hotp, totp, verifyTotp, normalizeBackup, hashBackup,
  generateBackupCodes, findBackup };
