// Menghitung isi faktur (DPP, DPP Nilai Lain, PPN) dari invoice yang sudah dibaca,
// sekaligus semua pengecekan yang hasilnya ditampilkan ke pengguna.
import { mulDiv, rupiah, toSen } from "./money.js";
import { isStamp, parseNumber } from "./parser.js";
import { normalizeUnit } from "./satuan.js";

export const DEFAULT_SETTINGS = {
  trxCode: "04",
  opt: "A",
  buyerName: "Kongsi PPN", // nama & alamat asli diisi otomatis oleh Coretax dari NPWP pembeli
  buyerAddress: "Jalan Jakarta",
  vatRate: 12, // PPN = 12% dari DPP Nilai Lain
  otherBaseNum: 11, // DPP Nilai Lain = 11/12 dari harga jual
  otherBaseDen: 12,
  shippingCode: "BIAYA KIRIM", // kunci data master untuk baris biaya kirim
  shippingName: "BIAYA KIRIM",
  inclusiveRounding: "sen", // harga termasuk PPN ÷ 1,11 dibulatkan ke "sen" (2 desimal) atau "rupiah"
};

/** Kunci pencocokan nama pembeli: huruf besar, tanpa titik/koma, spasi tunggal. */
export const customerKey = (name) => name.toUpperCase().replace(/[.,]/g, " ").replace(/\s+/g, " ").trim();

export function findCustomer(customers, name) {
  const key = customerKey(name);
  return customers.find((c) => customerKey(c.name) === key) ?? null;
}

/**
 * Tentukan dari angka PPN di invoice apakah harga barang belum atau sudah termasuk PPN.
 * Belum termasuk: PPN = 12% × 11/12 × dasar = 11% × dasar.
 * Sudah termasuk: dasar = harga jual × 1,11, jadi PPN = 11/111 × dasar.
 * Dasar = Sub Total − Diskon, dicoba tanpa dan dengan biaya kirim.
 */
export function detectVatMode(summary, lineCount, settings = DEFAULT_SETTINGS) {
  const { subTotal = 0, discount = 0, shipping = 0, ppn = 0 } = summary ?? {};
  const rateNum = settings.vatRate * settings.otherBaseNum; // 132
  const rateDen = settings.otherBaseDen * 100; // 1200 → 132/1200 = 11%
  const tolerance = Math.max(1, Math.ceil(lineCount / 2)); // selisih pembulatan per baris
  for (const withShipping of shipping ? [false, true] : [false]) {
    const base = subTotal - discount + (withShipping ? shipping : 0);
    if (base <= 0) continue;
    if (Math.abs(ppn - (base * rateNum) / rateDen) <= tolerance) return { mode: "exclusive", withShipping };
    if (Math.abs(ppn - (base * rateNum) / (rateDen + rateNum)) <= tolerance) return { mode: "inclusive", withShipping };
  }
  return { mode: "unknown", withShipping: false };
}

/** Bagi `amountSen` ke tiap baris sesuai bobotnya; sisa pembulatan masuk ke baris terbesar. */
export function allocate(amountSen, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  if (!amountSen || !total) return weights.map(() => 0);
  const unit = amountSen % 100 === 0 ? 100 : 1; // dibagi per rupiah penuh kalau bisa
  const parts = weights.map((w) => mulDiv(amountSen / unit, w, total) * unit);
  parts[weights.indexOf(Math.max(...weights))] += amountSen - parts.reduce((a, b) => a + b, 0);
  return parts;
}

/**
 * Harga termasuk PPN: geser Harga Jual (DPP) per baris supaya jumlah PPN tepat `vatTargetSen` (PPN invoice) dan
 * jumlah Harga Jual, dibulatkan ke rupiah seperti di Coretax, sama dengan `baseTargetSen` (diusahakan tepat, boleh
 * kurang dari Rp 0,50 darinya). Setiap baris tetap PPN = 12% × DPP Nilai Lain (dibulatkan ke rupiah). PPN invoice
 * dibagi ke baris sesuai nilainya, lalu Harga Jual tiap baris dipilih di rentang yang menghasilkan bagian PPN itu.
 * Hasil null kalau tidak ada pilihan yang memenuhi.
 * Mengembalikan { lines, adjusted: [{ no, name, fromSen, toSen }] }.
 */
export function fitInclusive(lines, baseTargetSen, vatTargetSen, settings = DEFAULT_SETTINGS) {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const otherOf = (d) => mulDiv(d, s.otherBaseNum, s.otherBaseDen);
  const vatOf = (d) => mulDiv(otherOf(d), s.vatRate, 100 * 100) * 100;
  // DPP terkecil yang PPN-nya ≥ v (PPN naik seiring DPP)
  const minFor = (v) => {
    let lo = 0;
    let hi = Math.max(100, Math.ceil((v * 100 * 2) / s.vatRate) + 10000);
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (vatOf(mid) >= v) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
  if (vatTargetSen % 100 || !lines.length) return null; // PPN per baris selalu rupiah penuh
  const vats = allocate(vatTargetSen, lines.map((l) => Math.max(l.taxBaseSen, 0)));
  const ranges = vats.map((v) => [minFor(v), minFor(v + 100) - 1]);
  if (ranges.some(([lo, hi]) => lo > hi)) return null;
  const dpp = lines.map((l, i) => Math.min(Math.max(l.taxBaseSen, ranges[i][0]), ranges[i][1]));
  let rest = baseTargetSen - dpp.reduce((a, b) => a + b, 0);
  for (const i of lines.map((_, i) => i).sort((a, b) => lines[b].taxBaseSen - lines[a].taxBaseSen)) {
    if (!rest) break;
    const step = rest > 0 ? Math.min(rest, ranges[i][1] - dpp[i]) : -Math.min(-rest, dpp[i] - ranges[i][0]);
    dpp[i] += step;
    rest -= step;
  }
  if (rest < -49 || rest > 50) return null; // sisa < Rp 0,50: dibulatkan ke rupiah tetap sama

  const adjusted = [];
  const out = lines.map((l, i) => {
    const d = dpp[i];
    if (d === l.taxBaseSen) return l;
    adjusted.push({ no: l.no, name: l.name, fromSen: l.taxBaseSen, toSen: d });
    // Harga × Qty − Potongan = DPP. Tanpa potongan: harga per unit dibulatkan ke atas, sisanya jadi potongan kecil.
    let priceSen = l.discountSen ? l.priceSen : Math.ceil(d / l.qty);
    if (Math.round(priceSen * l.qty) < d) priceSen = Math.ceil(d / l.qty);
    const discountSen = Math.round(priceSen * l.qty) - d;
    return { ...l, priceSen, discountSen, taxBaseSen: d, otherTaxBaseSen: otherOf(d), vatSen: vatOf(d) };
  });
  return { lines: out, adjusted };
}

/** Apakah kolom Disc cocok dengan selisih Qty × Harga − Total Harga (rupiah per baris, per unit, atau persen). */
function discountColumnMatches(line, lineDiscSen) {
  const text = line.disc.trim();
  const isPercent = text.endsWith("%");
  const value = text === "" ? 0 : parseNumber(isPercent ? text.slice(0, -1) : text);
  if (value == null) return false;
  const gross = Math.round(line.qty * line.price * 100);
  const candidates = isPercent
    ? [Math.round((gross * value) / 100)]
    : [toSen(value), Math.round(toSen(value) * line.qty), Math.round((gross * value) / 100)];
  return candidates.some((c) => Math.abs(c - lineDiscSen) <= 100);
}

/**
 * Susun satu faktur dari satu invoice.
 * master = { customers: [{ name, npwp, nitku, trxCode? }], items: { [kodeInternal]: { coretaxCode, unit?, opt? } },
 *            units: { [satuanInvoice]: "UM.xxxx" } }
 */
export function computeFaktur(invoice, master, settings = {}) {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const checks = [];
  // Bagian invoice yang bermasalah, untuk diberi tanda merah di Lihat PDF: indeks baris, kunci ringkasan, kunci kop
  const flags = { lines: new Set(), summary: new Set(), header: new Set() };
  const check = (level, message, flag) => {
    checks.push({ level, message });
    for (const [kind, value] of Object.entries(flag ?? {})) flags[kind].add(value);
  };
  const sum = { subTotal: 0, discount: 0, ppn: 0, shipping: 0, total: 0, ...invoice.summary };
  // Baris yang dihapus pengguna (mis. catatan yang terbaca sebagai barang) tidak ikut faktur. Yang disimpan adalah
  // urutan barisnya (pos, mulai 1), sama dengan nomor tanda di Lihat PDF. Kalau yang dihapus ternyata barang,
  // jumlah baris tidak lagi sama dengan Sub Total.
  const removed = new Set(invoice.removed ?? []);
  const all = invoice.lines.map((l, i) => ({ ...l, pos: i + 1 }));
  const kept = all.filter((l) => !removed.has(l.pos));
  const unread = (l) => l.qty == null || l.price == null || l.total == null;
  const unusable = (l) => unread(l) || !l.name || isStamp(l.name); // tidak bisa jadi baris faktur
  const lineLabel = (l) => `Baris ${l.no}${l.name ? ` "${l.name}"` : ""}`;
  const tolerance = Math.max(1, Math.ceil(kept.length / 2)) * 100; // sen

  for (const w of invoice.warnings) check("warn", w);
  for (const note of invoice.notes ?? []) check("info", note);
  for (const l of all) if (removed.has(l.pos)) check("info", `${lineLabel(l)} dihapus dari faktur atas pilihanmu`);
  for (const l of kept) {
    const why = (l.issues ?? []).join("; ");
    if (unusable(l)) {
      const what = unread(l) ? "tidak terbaca lengkap" : "tidak bisa masuk faktur";
      check("error", `${lineLabel(l)} ${what} (${why || "Qty, @Harga, atau Total Harga tidak terbaca"}). Kalau ini bukan barang, hapus baris ini.`, { lines: l.pos - 1 });
    } else if (why) check("warn", `${lineLabel(l)}: ${why}`, { lines: l.pos - 1 });
  }

  // 1. Semua halaman ada
  const pageCount = invoice.pages[0]?.of;
  const missing = [];
  for (let i = 1; i <= (pageCount ?? 0); i++) if (!invoice.pages.some((p) => p.index === i)) missing.push(i);
  if (!pageCount) check("warn", "Keterangan halaman tidak ditemukan");
  else if (missing.length) check("error", `Halaman ${missing.join(", ")} dari ${pageCount} tidak ada di PDF`);
  else check("ok", `${pageCount} halaman terbaca lengkap`);

  if (!invoice.summary) check("error", "Ringkasan (Sub Total, PPN, Total) tidak ditemukan");
  if (!kept.length) check("error", "Tidak ada baris barang yang terbaca");

  // 2. Baris barang lengkap: nomor urut (seperti tercetak, termasuk baris yang dihapus) dan jumlahnya sama dengan Sub Total
  if (invoice.lines.some((l, i) => l.no !== i + 1)) {
    check("warn", "Nomor urut baris barang tidak berurutan, mungkin ada baris yang terlewat");
  }
  const linesTotal = kept.reduce((a, l) => a + toSen(l.total ?? 0), 0);
  if (linesTotal !== toSen(sum.subTotal)) {
    check("error", `Jumlah semua baris (${rupiah(linesTotal)}) tidak sama dengan Sub Total (${rupiah(toSen(sum.subTotal))})`, { summary: "subTotal" });
  } else {
    check("ok", `Jumlah ${kept.filter((l) => l.total != null).length} baris barang sama dengan Sub Total`);
  }

  // 3. Diskon per baris
  for (const l of kept) {
    if (unusable(l)) continue; // sudah ditahan di atas
    const lineDisc = Math.round(l.qty * l.price * 100) - toSen(l.total);
    if (lineDisc < 0) check("error", `Baris ${l.no}: Total Harga lebih besar dari Qty × @Harga`, { lines: l.pos - 1 });
    else if (!discountColumnMatches(l, lineDisc)) {
      check("warn", `Baris ${l.no}: kolom Disc (${l.disc || "kosong"}) tidak cocok dengan selisih harga (${rupiah(lineDisc)})`, { lines: l.pos - 1 });
    }
  }

  // 4. Harga belum / sudah termasuk PPN
  const vat = detectVatMode(sum, kept.length, s);
  const inclusive = vat.mode === "inclusive";
  if (vat.mode === "exclusive") check("ok", "Harga belum termasuk PPN (PPN invoice = 12% × 11/12 × DPP)");
  else if (inclusive) check("info", "Harga di invoice sudah termasuk PPN: harga jual dihitung dengan membagi 1,11");
  else check("error", "PPN di invoice tidak cocok dengan rumus harga belum maupun sudah termasuk PPN, perlu dicek manual", { summary: "ppn" });
  if (sum.shipping && vat.mode !== "unknown") {
    check("info", vat.withShipping ? "PPN di invoice sudah termasuk biaya kirim" : "PPN di invoice belum termasuk biaya kirim");
  }

  const expectedTotal = sum.subTotal - sum.discount + sum.shipping + (inclusive ? 0 : sum.ppn);
  if (invoice.summary && Math.abs(expectedTotal - sum.total) > 1) {
    check("warn", `Total invoice (${rupiah(toSen(sum.total))}) tidak sama dengan perhitungan (${rupiah(toSen(expectedTotal))})`, { summary: "total" });
  }

  // 5. Baris faktur
  // Harga termasuk PPN = harga jual × (1 + 12% × 11/12) = harga jual × 1332/1200 (= 1,11)
  const inclNum = s.otherBaseDen * 100;
  const inclDen = s.otherBaseDen * 100 + s.vatRate * s.otherBaseNum;
  const toExcl = (sen) => {
    if (!inclusive) return sen;
    return s.inclusiveRounding === "rupiah" ? mulDiv(sen, inclNum, inclDen * 100) * 100 : mulDiv(sen, inclNum, inclDen);
  };
  const discountParts = allocate(toSen(sum.discount), kept.map((l) => toSen(l.total ?? 0)));
  const rows = kept.map((l, i) => ({
    pos: l.pos, // urutan baris di invoice, untuk menghapus dan mengembalikan baris
    no: l.no,
    issues: l.issues ?? [],
    incomplete: unusable(l),
    itemCode: l.code || l.name, // barang tanpa kode diingat lewat namanya
    name: l.name,
    invoiceUnit: l.unit,
    qty: l.qty ?? 0,
    priceSen: toExcl(toSen(l.price ?? 0)),
    discountSen: toExcl(Math.round((l.qty ?? 0) * (l.price ?? 0) * 100) - toSen(l.total ?? 0) + discountParts[i]),
  }));
  if (sum.shipping) {
    rows.push({ issues: [], incomplete: false, itemCode: s.shippingCode, name: s.shippingName, invoiceUnit: "", qty: 1, priceSen: toExcl(toSen(sum.shipping)), discountSen: 0 });
  }

  let lines = rows.map((r) => {
    const item = master.items?.[r.itemCode] ?? {};
    const taxBaseSen = Math.round(r.priceSen * r.qty) - r.discountSen;
    const otherTaxBaseSen = mulDiv(taxBaseSen, s.otherBaseNum, s.otherBaseDen);
    return {
      ...r,
      opt: item.opt || s.opt,
      code: item.coretaxCode || "",
      unit: item.unit || master.units?.[normalizeUnit(r.invoiceUnit)] || "",
      taxBaseSen,
      otherTaxBaseSen,
      vatSen: mulDiv(otherTaxBaseSen, s.vatRate, 100 * 100) * 100, // PPN dibulatkan ke rupiah penuh
    };
  });

  // Harga termasuk PPN: PPN dibulatkan per baris, jadi jumlahnya bisa meleset Rp 1–2 dari PPN invoice. Harga Jual
  // per baris digeser sedikit supaya PPN = PPN invoice dan Harga Jual + PPN = total invoice (tiap baris tetap
  // memenuhi rumus Coretax). Hanya kalau semua baris terbaca dan jumlahnya sama dengan Sub Total.
  let adjusted = [];
  if (inclusive && invoice.summary && linesTotal === toSen(sum.subTotal) && !lines.some((l) => l.incomplete)) {
    const covered = sum.shipping && !vat.withShipping ? lines.slice(0, -1) : lines; // biaya kirim di luar PPN invoice tidak digeser
    const grossSen = toSen(sum.subTotal - sum.discount + (vat.withShipping ? sum.shipping : 0));
    const vatTargetSen = toSen(sum.ppn);
    const vatNow = covered.reduce((a, l) => a + l.vatSen, 0);
    const baseNow = Math.round(covered.reduce((a, l) => a + l.taxBaseSen, 0) / 100) * 100;
    if (vatNow !== vatTargetSen || baseNow + vatNow !== grossSen) {
      const fit = fitInclusive(covered, grossSen - vatTargetSen, vatTargetSen, s);
      if (!fit) {
        check("warn", `PPN invoice (${rupiah(vatTargetSen)}) tidak bisa didapat dari Harga Jual ${rupiah(grossSen - vatTargetSen)} dengan rumus 11% per baris, cek manual`, { summary: "ppn" });
      } else {
        lines = [...fit.lines, ...lines.slice(covered.length)];
        adjusted = fit.adjusted;
        const shifts = adjusted.map((a) => `${a.no ? `baris ${a.no}` : a.name} ${rupiah(a.fromSen)} → ${rupiah(a.toSen)}`).join("; ");
        check("info", `Harga Jual disesuaikan supaya PPN sama dengan invoice (${rupiah(vatTargetSen)}): ${shifts}`);
      }
    }
  }

  const totals = {
    discountSen: lines.reduce((a, l) => a + l.discountSen, 0),
    taxBaseSen: lines.reduce((a, l) => a + l.taxBaseSen, 0),
    otherTaxBaseSen: lines.reduce((a, l) => a + l.otherTaxBaseSen, 0),
    vatSen: lines.reduce((a, l) => a + l.vatSen, 0),
  };

  // 6. Hasil faktur dicocokkan lagi dengan invoice. `compared` dipakai rekap: total faktur dan angka invoice,
  //    dibulatkan ke rupiah seperti di daftar faktur Coretax.
  const compared = [];
  const compare = (label, sen, wantSen) => {
    const want = Math.round(wantSen / 100);
    compared.push({ label, sen, want, diff: Math.round(sen / 100) - want });
  };
  if (vat.mode !== "unknown") {
    const shippingLine = sum.shipping ? lines.at(-1) : null;
    const shippingOutside = shippingLine && !vat.withShipping; // biaya kirim yang tidak tercakup PPN invoice
    const expectedVat = toSen(sum.ppn) + (shippingOutside ? shippingLine.vatSen : 0);
    // Harga Jual: belum termasuk PPN = Sub Total − Diskon + biaya kirim; termasuk PPN = (yang tercakup PPN invoice) − PPN invoice
    const expectedBase = inclusive
      ? toSen(sum.subTotal - sum.discount + (vat.withShipping ? sum.shipping : 0) - sum.ppn) + (shippingOutside ? shippingLine.taxBaseSen : 0)
      : toSen(sum.subTotal - sum.discount + sum.shipping);
    if (!inclusive && totals.taxBaseSen !== expectedBase) {
      check("error", `Total DPP faktur (${rupiah(totals.taxBaseSen)}) tidak sama dengan invoice (${rupiah(expectedBase)})`, { summary: "subTotal" });
    }
    compare("DPP", totals.taxBaseSen, expectedBase);
    const diff = totals.vatSen - expectedVat;
    if (diff === 0) check("ok", `PPN faktur sama dengan invoice (${rupiah(totals.vatSen)})`);
    else if (Math.abs(diff) <= tolerance) check("info", `PPN faktur ${rupiah(totals.vatSen)}, selisih pembulatan ${rupiah(diff)} dari invoice`);
    else check("warn", `PPN faktur ${rupiah(totals.vatSen)} berbeda ${rupiah(diff)} dari invoice (${rupiah(expectedVat)})`, { summary: "ppn" });
    compare("PPN", totals.vatSen, expectedVat);
    // Harga Jual + PPN, dibandingkan per rupiah: jumlah dua angka yang tampil di Coretax
    const want = Math.round(expectedBase / 100) + Math.round(expectedVat / 100);
    const got = Math.round(totals.taxBaseSen / 100) + Math.round(totals.vatSen / 100);
    compared.push({ label: "Total", sen: totals.taxBaseSen + totals.vatSen, want, diff: got - want });
  }

  // 7. Data master: pembeli, kode barang, satuan
  const customer = findCustomer(master.customers ?? [], invoice.buyerName);
  if (!customer) check("error", `Pembeli "${invoice.buyerName}" belum ada di data master`, { header: "buyer" });
  else {
    if (!/^\d{16}$/.test(customer.npwp)) check("error", "NPWP pembeli di data master harus 16 digit");
    if (!/^\d{22}$/.test(customer.nitku)) check("error", "NITKU pembeli di data master harus 22 digit");
    else if (!customer.nitku.startsWith(customer.npwp)) check("warn", "NITKU pembeli tidak diawali NPWP-nya");
  }
  // Baris yang tidak bisa jadi baris faktur sudah ditahan di atas; kode dan satuannya tidak perlu diminta.
  const usable = lines.filter((l) => !l.incomplete);
  const noCode = usable.filter((l) => !/^\d{6}$/.test(l.code)).length;
  const noUnit = usable.filter((l) => !/^UM\.\d{4}$/.test(l.unit)).length;
  if (noCode) check("error", `Kode barang Coretax belum diisi untuk ${noCode} baris`);
  if (noUnit) check("error", `Satuan Coretax belum diisi untuk ${noUnit} baris`);

  return {
    number: invoice.number,
    date: invoice.date,
    buyerName: invoice.buyerName,
    customer,
    trxCode: customer?.trxCode || s.trxCode,
    vatMode: vat,
    lines,
    totals,
    compared, // total faktur dibandingkan dengan invoice, untuk rekap
    adjusted, // baris yang Harga Jualnya digeser supaya PPN sama dengan invoice (harga termasuk PPN)
    checks,
    flags: { lines: [...flags.lines], summary: [...flags.summary], header: [...flags.header] },
    removed: all.filter((l) => removed.has(l.pos)).map((l) => l.pos), // urutan baris invoice yang dihapus
    ready: !checks.some((c) => c.level === "error"),
  };
}
