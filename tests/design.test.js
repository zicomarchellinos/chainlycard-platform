"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../src/cards");
const { createDb, DEMO_EMAIL, DEMO_PASSWORD } = require("../src/db");

test("custom design: photo/gallery/editor validated, bad input rejected", () => {
  const photo = C.parseCustomDesign({ type: "photo",
    image: "data:image/jpeg;base64,/9j/abc", zoom: 999, x: -5, brightness: 200 });
  assert.equal(photo.zoom, 260); assert.equal(photo.x, 0); assert.equal(photo.brightness, 130);
  assert.equal(C.parseCustomDesign({ type: "gallery", gallery: "batik" }).gallery, "batik");
  assert.equal(C.parseCustomDesign({ type: "editor", grad: "senja", pattern: "stars" }).pattern, "stars");
  assert.throws(() => C.parseCustomDesign({ type: "photo", image: "http://x/y.jpg" }), /dataURL/);
  assert.throws(() => C.parseCustomDesign({ type: "gallery", gallery: "nope" }), /gallery/);
  assert.throws(() => C.parseCustomDesign({ type: "photo",
    image: "data:image/jpeg;base64," + "a".repeat(300001) }), /terlalu besar/);
});

test("custom design applies to group, reset clears, reprint charges exact fee", () => {
  const store = createDb(":memory:");
  const u = store.login(DEMO_EMAIL, DEMO_PASSWORD);
  store.updateProfile(u.id, { bankLinked: true, bankBalance: 100000 });
  const v = store.issueCard(u.id, { kind: "debit", form: "virtual" }).card;
  const p = store.issueCard(u.id, { kind: "debit", form: "physical" }).card;
  store.setCustomDesign(u.id, v.id, { type: "gallery", gallery: "jakarta" });
  assert.equal(store.getCard(u.id, v.id).customDesign.gallery, "jakarta");
  assert.equal(store.getCard(u.id, p.id).customDesign.gallery, "jakarta"); // group sync
  const r = store.reprintPhysical(u.id, p.id,
    { design: { type: "editor", grad: "emas", pattern: "batik", sticker: "🪷" } });
  assert.equal(r.fee, 25000);
  assert.equal(r.bankBalance, 75000); // exact debit
  assert.equal(r.card.reprint.stage, 0);
  assert.equal(store.getCard(u.id, v.id).customDesign.grad, "emas");
  assert.throws(() => store.reprintPhysical(u.id, p.id,
    { design: { type: "gallery", gallery: "laut" } }), /sedang berjalan/);
  store.resetCustomDesign(u.id, v.id);
  assert.equal(store.getCard(u.id, v.id).customDesign, null);
  assert.equal(store.getCard(u.id, p.id).customDesign, null);
});
