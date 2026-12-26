"use strict";
/** ChainlyCard backend — node:http only (no external deps, same pattern as
 *  sibling Chainly repos). Express-style route table below. Demo/fiktif. */
const http = require("node:http"), fs = require("node:fs"), path = require("node:path");
const crypto = require("node:crypto");
const { createDb } = require("./src/db");
const C = require("./src/cards");

const store = createDb();
const PORT = process.env.PORT || 4185;
const INDEX = path.join(__dirname, "public", "index.html");
const sessions = new Map(); // token -> userId (demo, in-memory)

function json(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise((r) => { let d = "";
    req.on("data", (c) => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on("end", () => { try { r(JSON.parse(d || "{}")); } catch { r({}); } }); });
}
function auth(req) {
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const uid = sessions.get(token);
  if (!uid) C.fail("login diperlukan (ChainlySSO demo)", 401);
  return uid;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname, m = req.method;
  try {
    if (p === "/" || p === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(fs.readFileSync(INDEX));
    }
    if (p === "/api/health") return json(res, 200, { ok: true, app: "chainlycard" });
    if (p === "/api/auth/login" && m === "POST") {
      const b = await body(req);
      const user = store.login(b.email, b.password);
      const token = crypto.randomBytes(24).toString("hex");
      sessions.set(token, user.id);
      return json(res, 200, { token, user });
    }

    const uid = auth(req); // everything below needs login
    if (p === "/api/me" && m === "GET")
      return json(res, 200, { user: store.getUser(uid), profile: store.getProfile(uid) });
    if (p === "/api/profile" && m === "GET")
      return json(res, 200, { profile: store.getProfile(uid) });
    // Demo gate switch: bankLinked (ChainlyBank) / financeApproved+financeLimit
    // (ChainlyFinance) / bankBalance stand in for ecosystem integration callbacks.
    if (p === "/api/profile" && (m === "POST" || m === "PATCH"))
      return json(res, 200, { profile: store.updateProfile(uid, await body(req)) });

    // Chainly Secure (TOTP 3-D Secure-style for online card payments)
    if (p === "/api/security" && m === "GET")
      return json(res, 200, { security: store.getSecurity(uid) });
    if (p === "/api/security/toggle" && m === "POST") {
      const b = await body(req);
      return json(res, 200, { security: store.setSecureEnabled(uid, !!b.enabled) });
    }
    if (p === "/api/security/totp/setup" && m === "POST")
      return json(res, 200, store.setupTotp(uid, await body(req)));
    if (p === "/api/security/totp/verify" && m === "POST") {
      const b = await body(req);
      return json(res, 200, store.verifyTotpSetup(uid, b.code));
    }

    if (p === "/api/cards" && m === "GET")
      return json(res, 200, { cards: store.listCards(uid) });
    if (p === "/api/cards/issue" && m === "POST")
      return json(res, 201, store.issueCard(uid, await body(req)));
    let mm;
    // Convenience aliases: /api/cards/{debit,credit}/{virtual,physical}
    if ((mm = p.match(/^\/api\/cards\/(debit|credit)\/(virtual|physical)$/)) && m === "POST")
      return json(res, 201, store.issueCard(uid,
        { ...(await body(req)), kind: mm[1], form: mm[2] }));
    if ((mm = p.match(/^\/api\/cards\/([^/]+)$/)) && m === "GET")
      return json(res, 200, { card: store.getCard(uid, mm[1]) });
    if ((mm = p.match(/^\/api\/cards\/([^/]+)\/freeze$/)) && m === "POST")
      return json(res, 200, { card: store.setFrozen(uid, mm[1], true) });
    if ((mm = p.match(/^\/api\/cards\/([^/]+)\/unfreeze$/)) && m === "POST")
      return json(res, 200, { card: store.setFrozen(uid, mm[1], false) });
    if ((mm = p.match(/^\/api\/cards\/([^/]+)\/regenerate$/)) && m === "POST")
      return json(res, 200, store.regenerateCard(uid, mm[1]));
    if ((mm = p.match(/^\/api\/cards\/([^/]+)\/tracking\/advance$/)) && m === "POST")
      return json(res, 200, { card: store.advanceTracking(uid, mm[1]) });
    if ((mm = p.match(/^\/api\/cards\/([^/]+)\/activate$/)) && m === "POST") {
      const b = await body(req);
      return json(res, 200, { card: store.activateCard(uid, mm[1], b.pin) });
    }
    if ((mm = p.match(/^\/api\/cards\/([^/]+)\/design$/)) && (m === "POST" || m === "PATCH"))
      return json(res, 200, { card: store.setCustomDesign(uid, mm[1], await body(req)) });
    if ((mm = p.match(/^\/api\/cards\/([^/]+)\/design\/reset$/)) && m === "POST")
      return json(res, 200, { card: store.resetCustomDesign(uid, mm[1]) });
    if ((mm = p.match(/^\/api\/cards\/([^/]+)\/reprint$/)) && m === "POST")
      return json(res, 200, store.reprintPhysical(uid, mm[1], await body(req)));
    if ((mm = p.match(/^\/api\/cards\/([^/]+)\/settings$/)) && (m === "POST" || m === "PATCH"))
      return json(res, 200, { card: store.updateSettings(uid, mm[1], await body(req)) });
    if ((mm = p.match(/^\/api\/cards\/([^/]+)\/pay$/)) && m === "POST")
      return json(res, 200, store.payWithCard(uid, mm[1], await body(req)));
    if ((mm = p.match(/^\/api\/cards\/([^/]+)\/transactions$/)) && m === "GET")
      return json(res, 200, { transactions: store.listTransactions(uid, mm[1]) });
    if ((mm = p.match(/^\/api\/cards\/([^/]+)\/bill$/)) && m === "GET")
      return json(res, 200, store.creditBill(uid, mm[1]));
    if ((mm = p.match(/^\/api\/cards\/([^/]+)\/bill\/pay$/)) && m === "POST")
      return json(res, 200, store.payBill(uid, { ...(await body(req)), cardId: mm[1] }));

    if (p === "/api/transactions" && m === "GET")
      return json(res, 200, { transactions: store.listTransactions(uid, url.searchParams.get("cardId") || undefined) });
    if ((mm = p.match(/^\/api\/transactions\/([^/]+)\/dispute$/)) && m === "POST")
      return json(res, 200, { transaction: store.disputeTransaction(uid, mm[1], await body(req)) });
    if (p === "/api/bill" && m === "GET") return json(res, 200, store.creditBill(uid));
    if (p === "/api/bill/pay" && m === "POST")
      return json(res, 200, store.payBill(uid, await body(req)));
    if (p === "/api/notifications" && m === "GET")
      return json(res, 200, { notifications: store.notifications(uid) });
    return json(res, 404, { error: "not found" });
  } catch (e) { return json(res, e.status || 400, { error: e.message }); }
});

if (require.main === module)
  server.listen(PORT, () => console.log("chainlycard on http://localhost:" + PORT));
module.exports = { server, store };
