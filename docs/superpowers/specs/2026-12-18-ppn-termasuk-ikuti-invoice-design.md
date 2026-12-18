# Harga termasuk PPN: PPN faktur mengikuti PPN invoice

## Tujuan
Untuk invoice yang harganya sudah termasuk PPN, PPN di XML harus sama persis dengan PPN invoice, dan
Harga Jual + PPN sama dengan Total invoice, supaya daftar faktur Coretax cocok tanpa selisih Rp 1–2.
Sekarang PPN dihitung dan dibulatkan per baris, jadi pada invoice banyak baris PPN bisa meleset (±47% dari
5.000 invoice acak 2–11 baris).

## Bukan tujuan / anti-tujuan
- Tidak boleh menaruh selisih langsung ke PPN: setiap baris tetap PPN = 12% × DPP Nilai Lain (dibulatkan ke rupiah).
- Harga belum termasuk PPN tidak diubah.
- Tidak menebak kalau PPN invoice tidak masuk akal: faktur tidak disesuaikan dan diberi peringatan.

## Pendekatan (dipilih)
1. Hitung seperti biasa (÷ 1,11 per baris). Kalau PPN total sudah sama dengan PPN invoice dan Harga Jual + PPN
   sama dengan total invoice (dalam rupiah), tidak ada yang diubah.
2. Kalau tidak: target PPN = PPN invoice (P), target Harga Jual = dasar termasuk PPN − P (H), hanya atas baris
   yang tercakup PPN invoice (biaya kirim ikut kalau PPN invoice sudah termasuk biaya kirim).
3. P dibagi ke baris sesuai nilainya. Untuk tiap baris dicari rentang Harga Jual yang PPN-nya (lewat DPP Nilai
   Lain) tepat bagian PPN baris itu; Harga Jual dipilih di rentang itu sehingga jumlahnya tepat H.
   Kalau tidak ada pilihan yang memenuhi, perhitungan biasa dipakai dan faktur diberi peringatan "PPN invoice
   tidak bisa didapat dari rumus 11%, cek manual".
4. Harga per unit dan Potongan Harga disesuaikan supaya Harga × Qty − Potongan = Harga Jual baris.
5. Kartu invoice mencatat baris yang digeser ("Baris 3: Harga Jual 12.345 → 12.351"). Tidak perlu persetujuan.

Alternatif yang ditolak: memasukkan selisih ke PPN satu baris (melanggar rumus Coretax); meminta persetujuan
per invoice (dipilih pengguna: cukup catatan karena hasil tetap dicek ulang).

## Rekap XML
- Kolom baru **Harga Jual + PPN**, dicocokkan dengan total invoice (✓ / ≠).
- Untuk harga termasuk PPN, Harga Jual kini dibandingkan dengan (total − PPN invoice).
- Faktur yang disesuaikan diberi tanda kecil "disesuaikan ke PPN invoice". Kolom ini ikut di Salin rekap dan Riwayat.
