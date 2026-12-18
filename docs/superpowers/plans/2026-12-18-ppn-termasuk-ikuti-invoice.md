# PPN Termasuk Mengikuti Invoice — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Untuk harga termasuk PPN, PPN faktur = PPN invoice dan Harga Jual + PPN = total invoice, dengan setiap baris tetap memenuhi rumus Coretax; rekap menampilkan kolom Harga Jual + PPN.

**Architecture:** Fungsi murni baru `fitInclusive` di `src/calc.js` dipanggil di akhir `computeFaktur` (mode inclusive) sebelum `totals`; menghasilkan baris baru + daftar penyesuaian. `compared` diperluas dengan "DPP" (inclusive) dan "Total". `app/main.js` menambah kolom rekap.

**Tech Stack:** JavaScript ES modules, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-18-ppn-termasuk-ikuti-invoice-design.md`

## Global Constraints
- Semua uang dalam sen (integer); pembulatan lewat `mulDiv`.
- Tiap baris: `otherTaxBaseSen = mulDiv(taxBaseSen, 11, 12)`, `vatSen = mulDiv(otherTaxBaseSen, 12, 10000) * 100`, `round(priceSen × qty) − discountSen = taxBaseSen` (toleransi 1 sen, dicek `verifyXml`).
- Teks pengguna dalam bahasa Indonesia, gaya pesan yang sudah ada.

## Review Focus
- Invoice inclusive satu baris yang sudah cocok: tidak ada penyesuaian, angka tidak berubah (tes yang ada tetap lulus).
- PPN invoice yang mustahil dari rumus 11%: tanpa penyesuaian, ada `warn`, faktur tidak ditahan karena itu.
- Qty > 1 / desimal: harga per unit dan potongan tetap memenuhi Harga × Qty − Potongan = DPP, potongan ≥ 0.
- Biaya kirim di luar PPN invoice (`withShipping=false`): baris kirim tidak digeser.
- XML hasil penyesuaian lolos `verifyXml` (uji acak).

---

### Task 1: `fitInclusive` + integrasi di `computeFaktur`

**Files:** Modify `src/calc.js`; Test `tests/calc.test.js`

**Interfaces:**
- Produces: `fitInclusive(lines, vatTargetSen, settings) -> { lines, adjusted: [{ no, name, fromSen, toSen }] } | null` (null = tidak mungkin). `lines` = baris yang tercakup PPN invoice dengan `priceSen, qty, discountSen, taxBaseSen, otherTaxBaseSen, vatSen`; target Harga Jual = jumlah dasar termasuk PPN − `vatTargetSen`.
- Faktur hasil `computeFaktur` mendapat `adjusted` (array, kosong kalau tidak ada).

- [ ] Tes gagal: (a) 3 baris contoh simulasi yang meleset (mis. total 1.203.000 dengan 11 baris dari sim) → `totals.vatSen === toSen(ppn)`, `round(taxBase)+vat === total`, `adjusted.length > 0`, `verifyXml` bersih; (b) PPN mustahil → `warn` berisi "cek manual", `adjusted` kosong; (c) qty 3 → potongan ≥ 0, rumus baris terpenuhi; (d) uji acak 300 invoice 2–11 baris → semua cocok.
- [ ] Implementasi: alokasikan PPN ke baris dengan `allocate` (bobot = dasar termasuk PPN per baris), cari rentang DPP tiap baris dengan pencarian biner atas fungsi PPN-dari-DPP (monoton), mulai dari DPP sekarang yang dijepit ke rentang, lalu bagikan sisa ke baris dengan ruang (terbesar dulu). Harga: pakai `priceSen` lama, potongan = round(price×qty) − DPP; kalau negatif, price = ceil(DPP/qty).
- [ ] Hanya dijalankan kalau PPN total ≠ target atau Harga Jual + PPN (rupiah) ≠ total invoice; catat `info` per baris yang digeser.
- [ ] `npm test` lulus; commit.

### Task 2: Pembanding rekap
**Files:** Modify `src/calc.js`; Test `tests/calc.test.js`
- [ ] Tes: inclusive → `compared` berisi `["DPP", H]`, `["PPN", P]`, `["Total", H+P]`; exclusive → tambah `["Total", DPP+PPN]`. Perbarui tes rekap yang ada.
- [ ] Implementasi `compare("DPP")` untuk inclusive dan `compare("Total")` untuk keduanya; commit.

### Task 3: Kolom rekap di aplikasi
**Files:** Modify `app/main.js`, `README.md`; Test `tests/app.test.js` jika relevan
- [ ] `RECAP_AMOUNTS` + `["grossSen", "Harga Jual + PPN", "Total"]`; `recapRow` dan baris Riwayat menghitung `grossSen = taxBaseSen + vatSen`; `copyRecap` ikut kolom ini; tanda "disesuaikan ke PPN invoice" di sel Referensi bila `f.adjusted.length`.
- [ ] Cek di browser (mode `?coba`) atau tes app; README langkah 4 diperbarui; commit & push.
