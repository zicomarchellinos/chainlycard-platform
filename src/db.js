"use strict";
/** SQLite persistence (node:sqlite, built into Node >=22). Demo data only.
 *  Full card number and CVV are NEVER stored: only masked/last4 plus sha256
 *  hashes (see src/cards.js). The full number + CVV exist only in the issue /
 *  regenerate response, once, like a real issuer showing them at creation. */
const { DatabaseSync } = require("node:sqlite");
const crypto = require("node:crypto");
const C = require("./cards");
const T = require("./totp");

const DEMO_EMAIL = "chainly@chainly.id";
const DEMO_PASSWORD = "chainly-demo";
const now = () => new Date().toISOString();
const id = (p) => p + crypto.randomBytes(5).toString("hex").toUpperCase();

function createDb(path = process.env.CHAINLYCARD_DB || ":memory:") {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS users(
      id TEXT PRIMARY KEY, email TEXT UNIQUE, password_hash TEXT, name TEXT,
      bank_account_ref TEXT, bank_balance INTEGER NOT NULL DEFAULT 0,
      bank_linked INTEGER NOT NULL DEFAULT 0,
      finance_approved INTEGER NOT NULL DEFAULT 0,
      finance_limit INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS cards(
      id TEXT PRIMARY KEY, user_id TEXT, kind TEXT, form TEXT,
      masked_number TEXT, last4 TEXT, number_hash TEXT, cvv_hash TEXT, pin_hash TEXT,
      expiry TEXT, holder TEXT, status TEXT,
      tracking_step TEXT, tracking_code TEXT,
      credit_limit INTEGER NOT NULL DEFAULT 0, credit_used INTEGER NOT NULL DEFAULT 0,
      daily_limit INTEGER NOT NULL DEFAULT ${C.DEFAULT_DAILY_LIMIT},
      online_enabled INTEGER NOT NULL DEFAULT 1, atm_enabled INTEGER NOT NULL DEFAULT 0,
      contactless_enabled INTEGER NOT NULL DEFAULT 0,
      international_enabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT, activated_at TEXT, custom_design TEXT, reprint TEXT);
    CREATE TABLE IF NOT EXISTS transactions(
      id TEXT PRIMARY KEY, user_id TEXT, card_id TEXT, ref TEXT,
      type TEXT, merchant TEXT, amount INTEGER, channel TEXT,
      status TEXT, dispute_status TEXT, dispute_reason TEXT, created_at TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_ref ON transactions(user_id, ref)
      WHERE ref IS NOT NULL;
    CREATE TABLE IF NOT EXISTS security(
      user_id TEXT PRIMARY KEY,
      secure_enabled INTEGER NOT NULL DEFAULT 1,
      totp_secret TEXT, pending_secret TEXT,
      totp_active INTEGER NOT NULL DEFAULT 0,
      backup_hashes TEXT NOT NULL DEFAULT '[]',
      online_frozen_until INTEGER NOT NULL DEFAULT 0,
      fail_count INTEGER NOT NULL DEFAULT 0,
      history TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE IF NOT EXISTS notifications(
      id TEXT PRIMARY KEY, user_id TEXT, title TEXT, body TEXT,
      read INTEGER DEFAULT 0, created_at TEXT);
  `);

  // Migrasi kolom desain custom untuk DB lama.
  for (const col of ["custom_design", "reprint"]) {
    const cols = db.prepare("PRAGMA table_info(cards)").all().map((r) => r.name);
    if (!cols.includes(col)) db.exec(`ALTER TABLE cards ADD COLUMN ${col} TEXT`);
  }
  const tx = (fn) => { db.exec("BEGIN IMMEDIATE"); try { const r = fn(); db.exec("COMMIT"); return r; }
                       catch (e) { db.exec("ROLLBACK"); throw e; } };
  const notify = (userId, title, body) => db.prepare(
    "INSERT INTO notifications VALUES(?,?,?,?,0,?)").run(id("NTF-"), userId, title, body, now());

  function seed() {
    if (db.prepare("SELECT id FROM users WHERE email=?").get(DEMO_EMAIL)) return;
    // Profil baru mulai bersih: tanpa kartu, transaksi, saldo, atau gate contoh.
    // bankLinked / financeApproved baru menyala lewat POST /api/profile (demo),
    // meniru integrasi ChainlyBank (rekening terhubung) & ChainlyFinance
    // (profil kredit disetujui + limit) di ekosistem live.
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?,0,0,0,0)").run("USR-DEMO", DEMO_EMAIL,
      C.sha256(DEMO_PASSWORD), "Pengguna Demo Chainly", "CB-8808001234");
    notify("USR-DEMO", "Selamat datang di ChainlyCard",
      "Hubungkan ChainlyBank untuk kartu debit, atau selesaikan persetujuan ChainlyFinance untuk kartu kredit. Demo fiktif.");
  }

  const getUser = (uid) => {
    const r = db.prepare("SELECT * FROM users WHERE id=?").get(uid);
    if (!r) C.fail("pengguna tidak ditemukan", 404);
    return { id: r.id, email: r.email, name: r.name, bankAccountRef: r.bank_account_ref,
      bankBalance: r.bank_balance, bankLinked: !!r.bank_linked,
      financeApproved: !!r.finance_approved, financeLimit: r.finance_limit };
  };
  const login = (email, password) => {
    const u = db.prepare("SELECT * FROM users WHERE email=?").get(String(email || "").toLowerCase());
    if (!u || u.password_hash !== C.sha256(String(password || "")))
      C.fail("email atau kata sandi salah", 401);
    return getUser(u.id);
  };
  const getProfile = (uid) => { const u = getUser(uid); return {
    bankLinked: u.bankLinked, bankAccountRef: u.bankAccountRef, bankBalance: u.bankBalance,
    financeApproved: u.financeApproved, financeLimit: u.financeLimit }; };

  /** Demo gate switch: stands in for the Bank/Finance integration callbacks. */
  function updateProfile(uid, input = {}) {
    const u = getUser(uid);
    const bankLinked = input.bankLinked != null ? !!input.bankLinked : u.bankLinked;
    const financeApproved = input.financeApproved != null ? !!input.financeApproved : u.financeApproved;
    let financeLimit = u.financeLimit, bankBalance = u.bankBalance;
    if (input.financeLimit != null) {
      financeLimit = Math.round(Number(input.financeLimit));
      if (!Number.isFinite(financeLimit) || financeLimit < 0) C.fail("financeLimit harus angka >= 0");
    }
    if (input.bankBalance != null) { // demo top-up of the linked ChainlyBank balance
      bankBalance = Math.round(Number(input.bankBalance));
      if (!Number.isFinite(bankBalance) || bankBalance < 0) C.fail("bankBalance harus angka >= 0");
    }
    db.prepare("UPDATE users SET bank_linked=?,finance_approved=?,finance_limit=?,bank_balance=? WHERE id=?")
      .run(bankLinked ? 1 : 0, financeApproved ? 1 : 0, financeLimit, bankBalance, uid);
    return getProfile(uid);
  }

  /* Masked card view — the ONLY shape list/get/settings/freeze ever return.
   * cvv is always "***", there is no full number and no pin/cvv hash. */
  const cardView = (r) => r && ({ id: r.id, kind: r.kind, form: r.form,
    maskedNumber: r.masked_number, last4: r.last4, cvv: "***", expiry: r.expiry,
    holder: r.holder, status: r.status, hasPin: !!r.pin_hash,
    tracking: r.form === "physical"
      ? { step: r.tracking_step, code: r.tracking_code, steps: C.TRACKING_STEPS } : null,
    creditLimit: r.credit_limit, creditUsed: r.credit_used,
    availableCredit: r.kind === "credit" ? Math.max(0, r.credit_limit - r.credit_used) : null,
    dailyLimit: r.daily_limit, onlineEnabled: !!r.online_enabled,
    atmEnabled: !!r.atm_enabled, contactlessEnabled: !!r.contactless_enabled,
    internationalEnabled: !!r.international_enabled,
    customDesign: r.custom_design ? JSON.parse(r.custom_design) : null,
    reprint: r.reprint ? JSON.parse(r.reprint) : null,
    createdAt: r.created_at, activatedAt: r.activated_at });
  const cardRow = (uid, cardId) => {
    const r = db.prepare("SELECT * FROM cards WHERE id=? AND user_id=?").get(cardId, uid);
    if (!r) C.fail("kartu tidak ditemukan", 404);
    return r;
  };
  const getCard = (uid, cardId) => cardView(cardRow(uid, cardId));
  const listCards = (uid) => db.prepare(
    "SELECT * FROM cards WHERE user_id=? ORDER BY created_at").all(uid).map(cardView);

  /** Issue any of the 4 combos. Gates: debit needs bankLinked (ChainlyBank),
   *  credit needs financeApproved + financeLimit > 0 (ChainlyFinance), and the
   *  card's creditLimit is copied from financeLimit at issue time.
   *  Virtual = active immediately. Physical = in_transit, tracking starts at
   *  "requested", and it must be delivered + activated (with PIN) before use.
   *  Returns the full number + CVV ONCE (demo); they are not stored. */
  function issueCard(uid, { kind, form, holder, pin } = {}) {
    if (!C.KINDS.includes(kind)) C.fail(`kind harus salah satu: ${C.KINDS.join(", ")}`);
    if (!C.FORMS.includes(form)) C.fail(`form harus salah satu: ${C.FORMS.join(", ")}`);
    const u = getUser(uid);
    if (kind === "debit" && !u.bankLinked)
      C.fail("hubungkan akun ChainlyBank dulu untuk kartu debit", 403);
    if (kind === "credit" && (!u.financeApproved || u.financeLimit <= 0))
      C.fail("kartu kredit butuh persetujuan ChainlyFinance dengan limit aktif", 403);
    // Maks 1 kartu debit + 1 kartu kredit per pengguna; virtual & fisik adalah
    // bentuk kartu yang sama, jadi request bentuk lain boleh, duplikat tidak.
    const live = db.prepare(
      "SELECT form FROM cards WHERE user_id=? AND kind=? AND status NOT IN ('lost','closed')").all(uid, kind);
    if (live.length > 1 || live.some((r) => r.form === form))
      C.fail(`sudah punya 1 kartu ${kind === "credit" ? "kredit" : "debit"} — maks 1 debit + 1 kredit`, 409);
    if (pin != null) C.validatePin(pin);
    const cardId = id("CRD-");
    const number = C.generateCardNumber(kind), cvv = C.generateCvv();
    const physical = form === "physical";
    db.prepare(`INSERT INTO cards VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      cardId, uid, kind, form, C.maskNumber(number), number.slice(-4),
      C.hashNumber(number), C.hashCvv(cardId, cvv),
      pin != null ? C.hashPin(cardId, pin) : null,
      C.expiryFrom(), String(holder || u.name).slice(0, 40).toUpperCase(),
      physical ? "in_transit" : "active",
      physical ? "requested" : null, physical ? id("CC-TRK-") : null,
      kind === "credit" ? u.financeLimit : 0, 0, C.DEFAULT_DAILY_LIMIT,
      1, physical ? 1 : 0, physical ? 1 : 0, 0, now(), physical ? null : now(), null, null);
    notify(uid, physical ? "Kartu fisik diproses" : "Kartu virtual aktif",
      `${kind === "debit" ? "Debit" : "Kredit"} ${form} •••• ${number.slice(-4)} (demo fiktif).`);
    return { card: getCard(uid, cardId), cardNumber: number, cvv,
      note: "Nomor & CVV penuh hanya ditampilkan sekali di respons ini (demo); yang tersimpan hanya hash + masked." };
  }

  function advanceTracking(uid, cardId) {
    const r = cardRow(uid, cardId);
    if (r.form !== "physical") C.fail("kartu virtual tidak punya pengiriman", 409);
    const next = C.nextTrackingStep(r.tracking_step);
    if (!next) C.fail("kartu sudah terkirim (delivered)", 409);
    db.prepare("UPDATE cards SET tracking_step=?, status=? WHERE id=?")
      .run(next, next === "delivered" ? "pending_activation" : "in_transit", cardId);
    if (next === "delivered") notify(uid, "Kartu fisik terkirim",
      `Kartu •••• ${r.last4} sudah sampai — aktifkan dengan PIN 6 digit.`);
    return getCard(uid, cardId);
  }
  function activateCard(uid, cardId, pin) {
    const r = cardRow(uid, cardId);
    if (r.form !== "physical" || r.status !== "pending_activation")
      C.fail("kartu belum bisa diaktifkan (harus fisik & sudah delivered)", 409);
    C.validatePin(pin);
    if (r.pin_hash && r.pin_hash !== C.hashPin(cardId, pin)) C.fail("PIN tidak cocok", 401);
    db.prepare("UPDATE cards SET status='active', pin_hash=?, activated_at=? WHERE id=?")
      .run(C.hashPin(cardId, pin), now(), cardId);
    notify(uid, "Kartu fisik aktif", `Kartu •••• ${r.last4} siap dipakai (demo).`);
    return getCard(uid, cardId);
  }
  function setFrozen(uid, cardId, frozen) {
    const r = cardRow(uid, cardId);
    if (frozen && r.status !== "active") C.fail(`kartu ${r.status} tidak bisa dibekukan`, 409);
    if (!frozen && r.status !== "frozen") C.fail("kartu tidak sedang dibekukan", 409);
    db.prepare("UPDATE cards SET status=? WHERE id=?").run(frozen ? "frozen" : "active", cardId);
    return getCard(uid, cardId);
  }
  /** Virtual only: new number + CVV (returned once), status/limits/toggles kept. */
  function regenerateCard(uid, cardId) {
    const r = cardRow(uid, cardId);
    if (r.form !== "virtual") C.fail("hanya kartu virtual yang bisa di-regenerate", 409);
    const number = C.generateCardNumber(r.kind), cvv = C.generateCvv();
    db.prepare("UPDATE cards SET masked_number=?,last4=?,number_hash=?,cvv_hash=? WHERE id=?")
      .run(C.maskNumber(number), number.slice(-4), C.hashNumber(number),
        C.hashCvv(cardId, cvv), cardId);
    return { card: getCard(uid, cardId), cardNumber: number, cvv,
      note: "Nomor lama tidak berlaku lagi. Nomor & CVV baru hanya ditampilkan sekali (demo)." };
  }
  /** Custom design applies to the whole card group (virtual + physical forms
   *  of the same debit/credit card). Reset removes the stored photo. */
  function setCustomDesign(uid, cardId, input) {
    const r = cardRow(uid, cardId);
    const design = C.parseCustomDesign(input);
    db.prepare(`UPDATE cards SET custom_design=? WHERE user_id=? AND kind=?
      AND status NOT IN ('lost','closed')`).run(JSON.stringify(design), uid, r.kind);
    notify(uid, "Desain custom diterapkan", `Kartu ${r.kind} •••• ${r.last4} (demo).`);
    return getCard(uid, cardId);
  }
  function resetCustomDesign(uid, cardId) {
    const r = cardRow(uid, cardId);
    db.prepare(`UPDATE cards SET custom_design=NULL WHERE user_id=? AND kind=?
      AND status NOT IN ('lost','closed')`).run(uid, r.kind);
    return getCard(uid, cardId);
  }
  /** Reprint physical card with custom design: fee debited from demo bank
   *  balance; old physical stays active until the new one is activated. */
  function reprintPhysical(uid, cardId, input = {}) {
    const r = cardRow(uid, cardId);
    if (r.form !== "physical") C.fail("cetak ulang hanya untuk kartu fisik", 409);
    if (r.reprint) C.fail("cetak ulang sedang berjalan", 409);
    const design = C.parseCustomDesign(input.design || input);
    const u = getUser(uid);
    if (u.bankBalance < C.REPRINT_FEE) C.fail("saldo ChainlyBank kurang untuk biaya cetak ulang", 402);
    return tx(() => {
      db.prepare("UPDATE users SET bank_balance=bank_balance-? WHERE id=?").run(C.REPRINT_FEE, uid);
      const reprint = { stage: 0, fee: C.REPRINT_FEE, at: now(), design };
      db.prepare(`UPDATE cards SET custom_design=? WHERE user_id=? AND kind=?
        AND status NOT IN ('lost','closed')`).run(JSON.stringify(design), uid, r.kind);
      db.prepare("UPDATE cards SET reprint=? WHERE id=?").run(JSON.stringify(reprint), cardId);
      db.prepare("INSERT INTO transactions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(
        id("TX-"), uid, cardId, id("CCREPRINT-"), "fee", "Cetak ulang kartu fisik desain custom",
        C.REPRINT_FEE, "online", "success", null, null, now());
      notify(uid, "Cetak ulang kartu fisik", `Biaya demo Rp${C.REPRINT_FEE} · •••• ${r.last4}.`);
      return { card: getCard(uid, cardId), fee: C.REPRINT_FEE,
        bankBalance: getUser(uid).bankBalance };
    });
  }
  function updateSettings(uid, cardId, input) {
    cardRow(uid, cardId);
    const s = C.parseSettings(input);
    const col = { dailyLimit: "daily_limit", onlineEnabled: "online_enabled",
      atmEnabled: "atm_enabled", contactlessEnabled: "contactless_enabled",
      internationalEnabled: "international_enabled" };
    for (const [k, v] of Object.entries(s))
      db.prepare(`UPDATE cards SET ${col[k]}=? WHERE id=?`)
        .run(typeof v === "boolean" ? (v ? 1 : 0) : v, cardId);
    return getCard(uid, cardId);
  }

  const txView = (r) => r && ({ id: r.id, cardId: r.card_id, ref: r.ref, type: r.type,
    merchant: r.merchant, amount: r.amount, channel: r.channel, status: r.status,
    disputeStatus: r.dispute_status, disputeReason: r.dispute_reason, createdAt: r.created_at });
  const txByRef = (uid, ref) => ref == null ? null
    : db.prepare("SELECT * FROM transactions WHERE user_id=? AND ref=?").get(uid, String(ref));
  function insertTx(uid, cardId, { ref, type, merchant, amount, channel }) {
    const txId = id("TX-");
    db.prepare("INSERT INTO transactions VALUES(?,?,?,?,?,?,?,?, 'approved','none',NULL,?)")
      .run(txId, uid, cardId, ref != null ? String(ref) : null, type,
        String(merchant || "Merchant").slice(0, 80), amount, channel || "online", now());
    return txView(db.prepare("SELECT * FROM transactions WHERE id=?").get(txId));
  }
  /** Idempotency: same ref + same card/amount/type replays the original result
   *  (no double debit, even if the card was frozen since). Same ref with a
   *  different payload is a 409 conflict. Returns null if ref is new/absent. */
  function replayIfDuplicate(uid, ref, cardId, amount, type) {
    const prev = txByRef(uid, ref);
    if (!prev) return null;
    if (prev.card_id !== cardId || prev.amount !== amount || prev.type !== type)
      C.fail(`ref "${ref}" sudah dipakai untuk transaksi lain`, 409);
    return { transaction: txView(prev), idempotent: true };
  }

  /* --- Chainly Secure (3-D Secure-style TOTP for online card payments) --- */
  function securityRow(uid) {
    let r = db.prepare("SELECT * FROM security WHERE user_id=?").get(uid);
    if (!r) { // default ON for online card payments; authenticator not yet active
      db.prepare("INSERT INTO security(user_id) VALUES(?)").run(uid);
      r = db.prepare("SELECT * FROM security WHERE user_id=?").get(uid);
    }
    return r;
  }
  const secHistory = (r) => { try { return JSON.parse(r.history) || [] } catch { return [] } };
  function pushHistory(uid, entry) {
    const r = securityRow(uid);
    const h = secHistory(r);
    h.unshift({ at: now(), ...entry });
    db.prepare("UPDATE security SET history=? WHERE user_id=?")
      .run(JSON.stringify(h.slice(0, 50)), uid);
  }
  /** Public view — never includes the secret or backup hashes. */
  function getSecurity(uid) {
    const r = securityRow(uid);
    return { secureEnabled: !!r.secure_enabled, totpActive: !!r.totp_active,
      backupRemaining: JSON.parse(r.backup_hashes).length,
      onlineFrozenUntil: r.online_frozen_until || 0,
      onlineFrozen: (r.online_frozen_until || 0) > Date.now(),
      history: secHistory(r) };
  }
  function setSecureEnabled(uid, enabled) {
    securityRow(uid);
    db.prepare("UPDATE security SET secure_enabled=? WHERE user_id=?")
      .run(enabled ? 1 : 0, uid);
    pushHistory(uid, { result: enabled ? "enabled" : "disabled", merchant: "Chainly Secure" });
    notify(uid, enabled ? "Chainly Secure aktif" : "Chainly Secure nonaktif",
      enabled ? "Pembayaran kartu online wajib kode OTP authenticator (demo)."
              : "Checkout kartu online hanya PIN/CVV (demo).");
    return getSecurity(uid);
  }
  /** Start setup / replace. Replacing an active authenticator requires a
   *  current valid code. Returns the pending secret + otpauth URI once. */
  function setupTotp(uid, { currentCode } = {}) {
    const r = securityRow(uid);
    if (r.totp_active && T.verifyTotp(r.totp_secret, currentCode) < 0)
      C.fail("ganti authenticator wajib kode OTP saat ini yang valid", 401);
    const secret = T.generateSecret();
    db.prepare("UPDATE security SET pending_secret=? WHERE user_id=?").run(secret, uid);
    const u = getUser(uid);
    return { secret, otpauthUri: T.otpauthUri(secret, u.email),
      note: "Pindai QR / masukkan secret ke aplikasi authenticator, lalu verifikasi kode pertama. Secret demo — jangan pakai untuk akun asli." };
  }
  /** Verify first code -> activate, issue 8 one-time backup codes (shown once). */
  function verifyTotpSetup(uid, code) {
    const r = securityRow(uid);
    if (!r.pending_secret) C.fail("belum ada setup authenticator yang menunggu verifikasi", 409);
    if (T.verifyTotp(r.pending_secret, code) < 0) {
      pushHistory(uid, { result: "setup_failed", merchant: "Chainly Secure" });
      C.fail("kode OTP salah — authenticator belum aktif", 401);
    }
    const backupCodes = T.generateBackupCodes(8);
    db.prepare(`UPDATE security SET totp_secret=pending_secret, pending_secret=NULL,
      totp_active=1, secure_enabled=1, backup_hashes=?, fail_count=0,
      online_frozen_until=0 WHERE user_id=?`)
      .run(JSON.stringify(backupCodes.map(T.hashBackup)), uid);
    pushHistory(uid, { result: "setup_success", merchant: "Chainly Secure" });
    notify(uid, "Authenticator Chainly Secure aktif",
      "Pembayaran kartu online sekarang wajib kode OTP (demo). Simpan kode cadangan.");
    return { security: getSecurity(uid), backupCodes };
  }
  /** Verify an OTP/backup code for an online payment. Throws on failure;
   *  3 consecutive failures freeze online payments for 15 minutes. */
  function assertSecureOtp(uid, { otp, backupCode, merchant, amount } = {}) {
    const r = securityRow(uid);
    if (!r.secure_enabled) return { skipped: true };
    if ((r.online_frozen_until || 0) > Date.now())
      C.fail("pembayaran online dibekukan sementara (Chainly Secure) — coba lagi nanti", 423);
    if (!r.totp_active)
      C.fail("Chainly Secure aktif tapi authenticator belum disiapkan — setup dulu di ChainlyCard", 403);
    let ok = false, via = "totp";
    if (otp != null && String(otp).trim() !== "") ok = T.verifyTotp(r.totp_secret, otp) >= 0;
    if (!ok && backupCode != null && String(backupCode).trim() !== "") {
      const hashes = JSON.parse(r.backup_hashes);
      const i = T.findBackup(hashes, backupCode);
      if (i >= 0) { hashes.splice(i, 1); via = "backup"; ok = true;
        db.prepare("UPDATE security SET backup_hashes=? WHERE user_id=?")
          .run(JSON.stringify(hashes), uid); }
    }
    if (!ok) {
      const fails = (r.fail_count || 0) + 1;
      const frozenUntil = fails >= 3 ? Date.now() + 15 * 60 * 1000 : (r.online_frozen_until || 0);
      db.prepare("UPDATE security SET fail_count=?, online_frozen_until=? WHERE user_id=?")
        .run(fails >= 3 ? 0 : fails, frozenUntil, uid);
      pushHistory(uid, { result: "failed", merchant: merchant || "Online", amount });
      if (fails >= 3) {
        pushHistory(uid, { result: "frozen", merchant: merchant || "Online", amount });
        notify(uid, "Pembayaran online dibekukan 15 menit",
          "3x kode OTP Chainly Secure salah (demo).");
        C.fail("kode OTP salah 3x — transaksi ditolak, pembayaran online dibekukan 15 menit", 423);
      }
      C.fail(otp == null && backupCode == null
        ? "pembayaran kartu online wajib kode OTP Chainly Secure"
        : `kode OTP salah — sisa percobaan ${3 - fails}`, 401);
    }
    db.prepare("UPDATE security SET fail_count=0 WHERE user_id=?").run(uid);
    pushHistory(uid, { result: "success", via, merchant: merchant || "Online", amount });
    return { ok: true, via };
  }

  /** Pay with a card. Debit checks the linked ChainlyBank balance (demo field
   *  bankBalance); credit checks creditLimit - creditUsed. Atomic: balance /
   *  used and the transaction row move together or not at all. */
  function payWithCard(uid, cardId, { amount, merchant, channel = "online", ref, pin, otp, backupCode } = {}) {
    amount = C.posInt(amount, "amount");
    const replay = replayIfDuplicate(uid, ref, cardId, amount, "purchase");
    if (replay) return { ...replay, card: getCard(uid, cardId), bankBalance: getUser(uid).bankBalance };
    if (channel === "online") {
      const r0 = cardRow(uid, cardId);
      const spent0 = db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM transactions
        WHERE card_id=? AND type='purchase' AND status IN ('approved','disputed')
        AND date(created_at)=date('now')`).get(cardId).s;
      C.assertPayable(cardView(r0), { amount, channel, spentToday: spent0 });
      const u0 = getUser(uid);
      if (r0.kind === "debit" && u0.bankBalance < amount)
        C.fail("saldo ChainlyBank tidak cukup", 402);
      if (r0.kind === "credit" && r0.credit_used + amount > r0.credit_limit)
        C.fail(`melebihi limit kredit tersisa Rp${(r0.credit_limit - r0.credit_used).toLocaleString("id-ID")}`, 402);
      assertSecureOtp(uid, { otp, backupCode, merchant, amount });
    }
    return tx(() => {
      const r = cardRow(uid, cardId);
      const spentToday = db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM transactions
        WHERE card_id=? AND type='purchase' AND status IN ('approved','disputed')
        AND date(created_at)=date('now')`).get(cardId).s;
      C.assertPayable(cardView(r), { amount, channel, spentToday });
      if (channel === "atm" && pin == null) C.fail("transaksi ATM wajib PIN", 401);
      if (pin != null && (!r.pin_hash || r.pin_hash !== C.hashPin(cardId, C.validatePin(pin))))
        C.fail("PIN salah", 401);
      const u = getUser(uid);
      if (r.kind === "debit") {
        if (u.bankBalance < amount) C.fail("saldo ChainlyBank tidak cukup", 402);
        db.prepare("UPDATE users SET bank_balance=bank_balance-? WHERE id=?").run(amount, uid);
      } else {
        if (r.credit_used + amount > r.credit_limit)
          C.fail(`melebihi limit kredit tersisa Rp${(r.credit_limit - r.credit_used).toLocaleString("id-ID")}`, 402);
        db.prepare("UPDATE cards SET credit_used=credit_used+? WHERE id=?").run(amount, cardId);
      }
      const transaction = insertTx(uid, cardId, { ref, type: "purchase", merchant, amount, channel });
      return { transaction, idempotent: false, card: getCard(uid, cardId),
        bankBalance: getUser(uid).bankBalance };
    });
  }

  const listTransactions = (uid, cardId) => db.prepare(
    `SELECT * FROM transactions WHERE user_id=? ${cardId ? "AND card_id=?" : ""}
     ORDER BY created_at DESC, rowid DESC`).all(...(cardId ? [uid, cardId] : [uid])).map(txView);

  function creditBill(uid, cardId) {
    const rows = cardId ? [cardRow(uid, cardId)]
      : db.prepare("SELECT * FROM cards WHERE user_id=? AND kind='credit' ORDER BY created_at").all(uid);
    for (const r of rows) if (r.kind !== "credit") C.fail("tagihan hanya untuk kartu kredit", 400);
    const cards = rows.map((r) => ({ cardId: r.id, last4: r.last4,
      ...C.computeBill({ creditLimit: r.credit_limit, creditUsed: r.credit_used }) }));
    return { cards, totalDue: cards.reduce((s, c) => s + c.totalDue, 0),
      minimumPayment: cards.reduce((s, c) => s + c.minimumPayment, 0),
      bankBalance: getUser(uid).bankBalance };
  }
  /** Pay a credit bill from the ChainlyBank balance. amount defaults to the
   *  full amount due; partial payments (>= any positive amount) are allowed. */
  function payBill(uid, { cardId, amount, ref } = {}) {
    let target = cardId;
    if (!target) {
      const due = db.prepare(`SELECT id FROM cards WHERE user_id=? AND kind='credit'
        AND credit_used>0 ORDER BY created_at LIMIT 1`).get(uid);
      if (!due) C.fail("tidak ada tagihan kartu kredit", 409);
      target = due.id;
    }
    const r0 = cardRow(uid, target);
    if (r0.kind !== "credit") C.fail("tagihan hanya untuk kartu kredit", 400);
    amount = amount != null ? C.posInt(amount, "amount") : r0.credit_used;
    const replay = replayIfDuplicate(uid, ref, target, amount, "bill_payment");
    if (replay) return { ...replay, bill: creditBill(uid, target) };
    return tx(() => {
      const r = cardRow(uid, target);
      if (r.credit_used <= 0) C.fail("tidak ada tagihan kartu kredit", 409);
      if (amount > r.credit_used)
        C.fail(`nominal melebihi tagihan Rp${r.credit_used.toLocaleString("id-ID")}`);
      const u = getUser(uid);
      if (u.bankBalance < amount) C.fail("saldo ChainlyBank tidak cukup untuk bayar tagihan", 402);
      db.prepare("UPDATE users SET bank_balance=bank_balance-? WHERE id=?").run(amount, uid);
      db.prepare("UPDATE cards SET credit_used=credit_used-? WHERE id=?").run(amount, target);
      const transaction = insertTx(uid, target, { ref, type: "bill_payment",
        merchant: "ChainlyCard — bayar tagihan", amount, channel: "online" });
      notify(uid, "Tagihan kartu kredit terbayar",
        `Rp${amount.toLocaleString("id-ID")} didebit dari ChainlyBank ${u.bankAccountRef}.`);
      return { transaction, idempotent: false, bill: creditBill(uid, target),
        bankBalance: getUser(uid).bankBalance };
    });
  }

  /** Open a dispute. No automatic refund — status becomes disputed/open for
   *  (fictional) investigation, mirroring real issuer flow. */
  function disputeTransaction(uid, txId, { reason } = {}) {
    const r = db.prepare("SELECT * FROM transactions WHERE id=? AND user_id=?").get(txId, uid);
    if (!r) C.fail("transaksi tidak ditemukan", 404);
    if (r.type !== "purchase") C.fail("hanya transaksi pembelian yang bisa di-dispute", 409);
    if (r.dispute_status === "open") C.fail("transaksi ini sudah dalam dispute", 409);
    reason = String(reason || "").trim();
    if (reason.length < 3) C.fail("alasan dispute wajib diisi");
    db.prepare("UPDATE transactions SET status='disputed',dispute_status='open',dispute_reason=? WHERE id=?")
      .run(reason.slice(0, 200), txId);
    notify(uid, "Dispute diterima", `Transaksi ${txId} sedang ditinjau (demo).`);
    return txView(db.prepare("SELECT * FROM transactions WHERE id=?").get(txId));
  }

  const notifications = (uid) => db.prepare(
    "SELECT id,title,body,read,created_at AS createdAt FROM notifications WHERE user_id=? ORDER BY created_at DESC, rowid DESC").all(uid);

  seed();
  return { db, login, getUser, getProfile, updateProfile, listCards, getCard, issueCard,
    getSecurity, setSecureEnabled, setupTotp, verifyTotpSetup,
    advanceTracking, activateCard, setFrozen, regenerateCard, updateSettings,
    setCustomDesign, resetCustomDesign, reprintPhysical,
    payWithCard, listTransactions, creditBill, payBill, disputeTransaction, notifications };
}

module.exports = { createDb, DEMO_EMAIL, DEMO_PASSWORD };
