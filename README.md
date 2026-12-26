# ChainlyCard

Backend **ChainlyCard** — folder terpisah `chainlycard/`, repo `chainlycard-platform`.

- **Kartu debit** (virtual & fisik) — terhubung ke **ChainlyBank**: butuh akun bank
  terhubung, pembayaran mendebit saldo bank.
- **Batas maks 1 kartu debit + 1 kartu kredit** per pengguna; virtual & fisik adalah bentuk kartu yang sama (request bentuk lain boleh, duplikat ditolak 409).
- **Kartu kredit** (virtual & fisik) — terhubung ke **ChainlyFinance**: butuh
  persetujuan finance, limit kartu mengikuti `financeLimit`, ada tagihan + bayar tagihan.
- Satu akun **ChainlySSO** dengan ekosistem Chainly lainnya; kartu dipakai bayar di
  **ChainlyMarketplace** dan merchant demo lain.

**Demo live:** https://zmsg.my.id/chainlycard/

> ⚠️ **Demo fiktif untuk portofolio.** Bukan penerbit kartu, bank, atau lembaga
> keuangan berizin (tidak terdaftar/berizin OJK/BI), bukan penawaran kartu nyata.
> Nomor kartu adalah nomor contoh Luhn-valid dengan BIN fiktif dan tidak bisa
> dipakai untuk pembayaran sungguhan. Semua saldo, limit, dan tagihan data contoh.

## Jalankan lokal

Butuh Node.js ≥ 22 (memakai `node:sqlite` bawaan). **Tanpa dependensi eksternal** —
server memakai `node:http` (pola yang sama dengan repo Chainly saudara seperti
`chainlyfinance`), jadi tidak perlu `npm install` / jaringan.

```bash
npm test    # node --test tests/*.test.js
npm start   # http://localhost:4185  (PORT=xxxx untuk ganti)
```

Database default in-memory. Untuk persisten:
`CHAINLYCARD_DB=./chainlycard.db npm start`.

Login demo: `chainly@chainly.id` / `chainly-demo` — profil baru mulai **bersih**:
tanpa kartu, transaksi, saldo, atau gate contoh. Dua gate harus menyala dulu:

- `bankLinked` — meniru rekening **ChainlyBank** terhubung → kartu debit bisa diterbitkan.
- `financeApproved` + `financeLimit > 0` — meniru persetujuan **ChainlyFinance**
  → kartu kredit bisa diterbitkan, `creditLimit` disalin dari `financeLimit` saat terbit.

Di backend demo ini keduanya disetel lewat `POST /api/profile` (juga `bankBalance`,
saldo ChainlyBank demo). Di ekosistem live, nilai itu datang dari ChainlyBank /
ChainlyFinance, bukan diisi pengguna.

## Cara kerja kartu

| Aspek | Perilaku |
|---|---|
| Terbit | Virtual langsung `active`. Fisik `in_transit` → tracking `requested → printing → shipped → out_for_delivery → delivered` → `pending_activation` → aktifkan dengan PIN 6 digit |
| Nomor & CVV | 16 digit Luhn-valid (BIN demo jaringan Mastercard debit `539900`, kredit `529900` (awalan 5, demo fiktif — bukan kartu Mastercard asli)), CVV 3 digit. **Hanya ditampilkan sekali** di respons issue/regenerate; yang tersimpan hanya masked (`•••• •••• •••• 1234`), last4, dan hash sha256. Semua respons lain: `cvv: "***"`, tanpa nomor penuh |
| PIN | Disimpan sebagai hash **sha256** tersalt id kartu (`hashPin`), tidak pernah dikembalikan. Demo frontend lama memakai hash djb2 di localStorage same-browser — djb2 **bukan** hash keamanan, hanya dipertahankan di `src/cards.js` untuk mengenali data demo lama; PIN baru selalu sha256 |
| Bayar debit | Cek saldo ChainlyBank (`bankBalance`) ≥ nominal, lalu debit persis nominalnya (atomik) |
| Bayar kredit | Cek `creditUsed + nominal ≤ creditLimit`, lalu `creditUsed` naik persis nominalnya; saldo bank tidak tersentuh |
| Penolakan | Kartu `frozen`/belum aktif → 409; channel dimatikan → 403; saldo/limit/limit-harian kurang → 402. Gagal = tidak ada perubahan |
| Idempotency | Kirim `ref` unik per transaksi (mis. id order marketplace). Ref sama + payload sama → hasil asli dikembalikan (`idempotent: true`), tidak debit dua kali — termasuk bila kartu sudah dibekukan sesudahnya. Ref sama + payload beda → 409 |
| Limit & toggle | `dailyLimit` (default Rp5 jt, `0` = tanpa cap harian), `onlineEnabled`, `atmEnabled`, `contactlessEnabled`, `internationalEnabled`. Channel bayar: `online`, `pos`, `contactless`, `atm` (wajib PIN), `international` |
| Regenerate | Kartu virtual saja: nomor + CVV baru (ditampilkan sekali), nomor lama hangus, status/limit/toggle tetap |
| Tagihan kredit | `totalDue = creditUsed`, pembayaran minimum = maks(Rp50 rb, 5% tagihan) dibatasi total tagihan, jatuh tempo demo 21 hari. Bayar tagihan mendebit ChainlyBank dan mengurangi `creditUsed`; boleh sebagian, default lunas penuh |
| Dispute | Transaksi pembelian → status `disputed`, `disputeStatus: "open"` untuk ditinjau. Tidak ada refund otomatis, seperti alur penerbit sungguhan |

## API

Semua endpoint selain health/login butuh `Authorization: Bearer <token>`.

| Method | Path | Keterangan |
|---|---|---|
| GET | `/api/health` | `{ ok: true, app: "chainlycard" }` |
| POST | `/api/auth/login` | login demo ChainlySSO → `{ token, user }` |
| GET | `/api/me` | user + profile (gate, saldo, limit finance) |
| GET | `/api/profile` | `bankLinked`, `bankBalance`, `financeApproved`, `financeLimit` |
| POST/PATCH | `/api/profile` | setel gate demo: `{ bankLinked, financeApproved, financeLimit, bankBalance }` |
| GET | `/api/cards` | daftar kartu (masked, `cvv: "***"`) |
| POST | `/api/cards/issue` | terbitkan `{ kind: "debit"\|"credit", form: "virtual"\|"physical", holder?, pin? }` → 201 + nomor/CVV sekali tampil; gate belum lolos → 403 |
| POST | `/api/cards/{debit,credit}/{virtual,physical}` | alias issue per jenis kartu |
| GET | `/api/cards/:id` | detail kartu (masked) |
| POST | `/api/cards/:id/freeze` · `/unfreeze` | bekukan / cairkan kartu aktif |
| POST | `/api/cards/:id/regenerate` | nomor+CVV baru, virtual saja |
| POST | `/api/cards/:id/tracking/advance` | majukan pengiriman kartu fisik satu langkah |
| POST | `/api/cards/:id/activate` | aktivasi kartu fisik terkirim `{ pin }` (6 digit) |
| POST/PATCH | `/api/cards/:id/settings` | `{ dailyLimit, onlineEnabled, atmEnabled, contactlessEnabled, internationalEnabled }` |
| POST | `/api/cards/:id/pay` | bayar `{ amount, merchant, channel?, ref?, pin?, otp?, backupCode? } — channel `online` wajib OTP Chainly Secure bila aktif` |
| GET | `/api/security` | status Chainly Secure (tanpa secret/hash): enabled, totpActive, backupRemaining, freeze, riwayat |
| POST | `/api/security/toggle` | `{ enabled }` — default ON untuk pembayaran kartu online |
| POST | `/api/security/totp/setup` | mulai setup/ganti authenticator (`{ currentCode }` wajib bila sudah aktif) → secret + `otpauthUri` sekali |
| POST | `/api/security/totp/verify` | `{ code }` kode pertama → aktif + 8 kode cadangan sekali tampil (tersimpan hash) |
| GET | `/api/cards/:id/transactions` | transaksi satu kartu |
| GET | `/api/cards/:id/bill` | tagihan kartu kredit itu |
| POST | `/api/cards/:id/bill/pay` | bayar tagihan kartu itu `{ amount?, ref? }` |
| GET | `/api/transactions` | semua transaksi (`?cardId=` untuk filter) |
| POST | `/api/transactions/:id/dispute` | buka dispute `{ reason }` |
| GET | `/api/bill` | tagihan gabungan semua kartu kredit |
| POST | `/api/bill/pay` | bayar tagihan `{ cardId?, amount?, ref? }` dari ChainlyBank |
| GET | `/api/notifications` | notifikasi pengguna |

Contoh:

```bash
TOKEN=$(curl -s localhost:4185/api/auth/login -H 'content-type: application/json' \
  -d '{"email":"chainly@chainly.id","password":"chainly-demo"}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')
curl -s localhost:4185/api/profile -X POST -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"bankLinked":true,"bankBalance":2000000}'
curl -s localhost:4185/api/cards/debit/virtual -X POST -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{}'
curl -s localhost:4185/api/bill -H "authorization: Bearer $TOKEN"
```

## Arsitektur & integrasi ekosistem

```
server.js        HTTP server (node:http), tabel rute gaya Express
src/cards.js     logika murni: Luhn/BIN demo, masking, hash PIN/CVV (sha256,
                 djb2 legacy-compat), langkah tracking, gate bayar, tagihan
src/db.js        node:sqlite: users (gate+saldo), cards (masked+hash saja),
                 transactions (ref unik = idempotency), notifications
                 — tanpa seed kartu/transaksi
public/          landing page sederhana → demo live
tests/           node --test (logika murni, store/atomisitas, API end-to-end)
```

- **ChainlyBank** — gate `bankLinked` + `bankAccountRef` meniru rekening terhubung;
  bayar debit dan bayar tagihan kredit mendebit `bankBalance` dalam satu transaksi
  SQLite (gagal = tidak ada perubahan, saldo kurang → 402).
- **ChainlyFinance** — gate `financeApproved`/`financeLimit` meniru profil kredit
  yang disetujui di ChainlyFinance; limit kartu kredit disalin dari `financeLimit`
  saat kartu terbit (perubahan limit finance sesudahnya tidak mengubah kartu lama).
- **ChainlyMarketplace** — checkout marketplace membayar lewat
  `POST /api/cards/:id/pay` dengan `merchant: "ChainlyMarketplace"` dan `ref` =
  id order, sehingga retry checkout tidak mendebit dua kali.
- **ChainlySSO** — akun demo yang sama (`chainly@chainly.id`) dengan layanan Chainly
  lain; di demo live, login disinkronkan same-origin seperti layanan Chainly lainnya.

## Lisensi

MIT © 2026 Zico Marchellino Sinaga — lihat [LICENSE](LICENSE).
