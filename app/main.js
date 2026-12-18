// Tampilan aplikasi: buka data master (PIN), baca PDF invoice, cek & lengkapi, lalu buat XML Coretax.
// Semua teks dari PDF dan data master dimasukkan sebagai teks biasa (bukan HTML).
import * as pdfjs from "../vendor/pdfjs/pdf.min.js";
import { computeFaktur, customerKey } from "../src/calc.js";
import { compareCoretax, readCoretaxFakturs } from "../src/coretax-pdf.js";
import { rowsFromText } from "../src/csv.js";
import * as M from "../src/master.js";
import { parseInvoices } from "../src/parser.js";
import { extractPages } from "../src/pdf-text.js";
import { normalizeUnit, TRX_CODES, UNIT_NAMES } from "../src/satuan.js";
import { fold, guessQuery, searchCodes, words } from "../src/search.js";
import { readXlsxRows } from "../src/xlsx.js";
import { VERSION } from "../src/version.js";
import { buildXml, verifyXml } from "../src/xml.js";
import { GitHubStore, MemoryStore } from "./storage.js";
import { seal, unseal, WrongPinError } from "./vault.js";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.js", import.meta.url).href;

const LOCAL_KEY = "fp-mmm";
const MAX_PIN_TRIES = 5;
const IDLE_LOCK_MS = 15 * 60 * 1000;
const DEMO = new URLSearchParams(location.search).has("coba");
const TOKEN_URL = "https://github.com/settings/personal-access-tokens/new";

const app = document.getElementById("app");
const state = {
  local: readLocal(), // { owner, repo, sealed, failed } — token di sini selalu terenkripsi
  store: null,
  master: null,
  shas: {},
  dirty: new Set(),
  saving: false,
  saveError: "",
  invoices: [],
  fakturs: [],
  coretax: [], // faktur pajak Coretax yang dipilih untuk dicocokkan: { file, faktur }
  exportInfo: null, // XML yang akan di-download dan hasil pemeriksaannya, dihitung ulang tiap render
  lastExport: null, // XML terakhir yang di-download dari daftar ini: { numbers, xml, at, file }
  view: "main",
  filter: null, // saringan daftar invoice menurut status: null (semua), "ok", "warn", atau "error"
  tab: "customers",
  query: "",
  filename: "",
  importErrors: [],
  open: {},
  lastActivity: Date.now(),
};

// ---------- utilitas ----------

function readLocal() {
  try {
    return JSON.parse(localStorage.getItem(LOCAL_KEY)) ?? {};
  } catch {
    return {};
  }
}

function writeLocal() {
  localStorage.setItem(LOCAL_KEY, JSON.stringify(state.local));
}

function forgetDevice() {
  localStorage.removeItem(LOCAL_KEY);
  state.local = {};
}

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value == null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key in el && typeof value !== "string") el[key] = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child != null && child !== false) el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

const pad = (n) => String(n).padStart(2, "0");
const num = (sen) => (sen / 100).toLocaleString("id-ID", { maximumFractionDigits: 2 });
const qtyText = (qty) => qty.toLocaleString("id-ID", { maximumFractionDigits: 4 });
const dateText = (iso) => (iso ? iso.split("-").reverse().join("-") : "tanggal ?");
const mask = (digits) => (digits ? `•••• ${String(digits).slice(-4)}` : "");
const byName = (a, b) => a.name.localeCompare(b.name, "id");
const isCode = (code) => /^\d{6}$/.test(code);
const isUnit = (unit) => /^UM\.\d{4}$/.test(unit);

function stamp() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function defaultFilename() {
  const d = new Date();
  const parts = { DD: pad(d.getDate()), MM: pad(d.getMonth() + 1), YYYY: String(d.getFullYear()) };
  const pattern = state.master.settings.namaFile || M.DEFAULT_MASTER_SETTINGS.namaFile;
  return pattern.replace(/\{(DD|MM|YYYY)\}/g, (_, key) => parts[key]);
}

function toast(message, level = "info") {
  for (const old of document.querySelectorAll(".toast")) old.remove();
  const el = h("div", { class: `toast ${level}`, role: "status" }, message);
  document.body.append(el);
  setTimeout(() => el.remove(), 4500);
}

function busy(text) {
  let el = document.getElementById("busy");
  if (!text) return el?.remove();
  if (!el) document.body.append((el = h("div", { id: "busy", role: "status" })));
  el.textContent = text;
}

function field(label, input, hint) {
  return h("label", { class: "field" }, h("span", {}, label), input, hint && h("small", {}, hint));
}

function formError(form, message) {
  const el = form.querySelector(".error");
  el.textContent = message;
  el.hidden = !message;
}

const formData = (form) => Object.fromEntries(new FormData(form));
const pinInput = (name, autocomplete = "new-password") =>
  h("input", { name, type: "password", inputmode: "numeric", autocomplete, required: true });

function unitSelect({ name, value = "", onChange, invalid = false, emptyLabel = "Pilih satuan…" }) {
  return h(
    "select",
    { name, class: invalid ? "invalid" : "", "aria-label": "Satuan Coretax", onchange: onChange && ((e) => onChange(e.target.value)) },
    h("option", { value: "" }, emptyLabel),
    Object.entries(UNIT_NAMES).map(([code, label]) => h("option", { value: code, selected: code === value }, `${label} (${code})`)),
  );
}

function trxSelect(name, value, emptyLabel) {
  return h(
    "select",
    { name },
    emptyLabel && h("option", { value: "" }, emptyLabel),
    Object.entries(TRX_CODES).map(([code, label]) => h("option", { value: code, selected: code === value }, `${code} - ${label}`)),
  );
}

function details(key, defaultOpen, summary, ...content) {
  return h(
    "details",
    { open: state.open[key] ?? defaultOpen, ontoggle: (e) => (state.open[key] = e.target.open) },
    h("summary", {}, summary),
    ...content,
  );
}

// ---------- mulai, PIN, dan koneksi ----------

function start() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  addEventListener("beforeunload", (e) => {
    if (state.dirty.size) e.preventDefault();
  });
  for (const ev of ["pointerdown", "keydown"]) addEventListener(ev, () => (state.lastActivity = Date.now()), { passive: true });
  setInterval(checkIdle, 30 * 1000);
  document.addEventListener("visibilitychange", checkIdle);
  listenForDrops();

  if (DEMO) return connect(new MemoryStore()).catch((err) => toast(err.message, "error"));
  if (state.local.sealed) showUnlock();
  else showSetup();
}

/** PDF bisa diseret dari folder lalu dilepas di mana saja di jendela aplikasi (setelah data master terbuka). */
function listenForDrops() {
  let depth = 0;
  const hasFiles = (e) => Boolean(state.master) && [...(e.dataTransfer?.types ?? [])].includes("Files");
  const stop = () => {
    depth = 0;
    document.body.classList.remove("dragging");
  };
  addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    depth++;
    document.body.classList.add("dragging");
  });
  addEventListener("dragleave", (e) => hasFiles(e) && --depth <= 0 && stop());
  addEventListener("dragover", (e) => hasFiles(e) && e.preventDefault());
  addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    stop();
    const files = [...e.dataTransfer.files].filter((f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf"));
    if (!files.length) return toast("Yang bisa dilepas di sini hanya file PDF.", "error");
    if (state.view !== "main") go("main");
    addPdfs(files);
  });
}

function showSetup(message = "") {
  const form = h(
    "form",
    {
      class: "card narrow",
      onsubmit: async (e) => {
        e.preventDefault();
        const d = formData(form);
        if (!/^\d{6,}$/.test(d.pin) || d.pin !== d.pin2) return formError(form, "PIN minimal 6 angka dan kedua isian harus sama.");
        busy("Menghubungkan ke GitHub…");
        try {
          const store = new GitHubStore({ owner: d.owner.trim(), repo: d.repo.trim(), token: d.token.trim() });
          await store.check();
          state.local = { owner: store.owner, repo: store.repo, sealed: await seal(store.token, d.pin), failed: 0 };
          writeLocal();
          await connect(store);
        } catch (err) {
          busy();
          formError(form, err.message);
        }
      },
    },
    h("h1", {}, "Hubungkan data master"),
    message && h("p", { class: "notice" }, message),
    h("p", { class: "muted" }, "Data master (NPWP pelanggan) disimpan di repo GitHub private milikmu. Token hanya disimpan di perangkat ini dalam keadaan terkunci PIN."),
    field("Pemilik repo", h("input", { name: "owner", value: "vill0701", required: true, autocapitalize: "off", spellcheck: "false" })),
    field("Nama repo data (harus private)", h("input", { name: "repo", value: "fp-mmm-data", required: true, autocapitalize: "off", spellcheck: "false" })),
    field("Token GitHub", h("input", { name: "token", type: "password", required: true, autocomplete: "off" })),
    details(
      "token-help",
      false,
      "Cara membuat token",
      h(
        "ol",
        {},
        h("li", {}, "Buka ", h("a", { href: TOKEN_URL, target: "_blank", rel: "noopener noreferrer" }, "halaman token GitHub"), "."),
        h("li", {}, "Repository access: Only select repositories, pilih repo data."),
        h("li", {}, "Permissions → Contents: Read and write."),
        h("li", {}, "Generate token, salin, lalu tempel di atas."),
      ),
    ),
    field("PIN baru (minimal 6 angka)", pinInput("pin")),
    field("Ulangi PIN", pinInput("pin2")),
    h("p", { class: "error", hidden: true }),
    h("button", { type: "submit" }, "Hubungkan"),
    h("p", { class: "muted" }, "Ingin melihat cara kerjanya dulu? ", h("a", { href: "?coba" }, "Buka mode coba"), " (data tidak disimpan)."),
  );
  app.replaceChildren(form);
}

function showUnlock(message = "") {
  const form = h(
    "form",
    {
      class: "card narrow",
      onsubmit: async (e) => {
        e.preventDefault();
        busy("Membuka…");
        try {
          const token = await unseal(state.local.sealed, formData(form).pin);
          state.local.failed = 0;
          writeLocal();
          await connect(new GitHubStore({ owner: state.local.owner, repo: state.local.repo, token }));
        } catch (err) {
          busy();
          if (!(err instanceof WrongPinError)) return formError(form, err.message);
          state.local.failed = (state.local.failed ?? 0) + 1;
          if (state.local.failed >= MAX_PIN_TRIES) {
            forgetDevice();
            return showSetup("PIN salah 5 kali. Demi keamanan, token dihapus dari perangkat ini. Masukkan token lagi.");
          }
          writeLocal();
          form.reset();
          formError(form, `PIN salah. Sisa ${MAX_PIN_TRIES - state.local.failed} kali percobaan.`);
        }
      },
    },
    h("h1", {}, "FP MMM"),
    h("p", {}, "Masukkan PIN untuk membuka data master."),
    message && h("p", { class: "notice" }, message),
    field("PIN", pinInput("pin", "current-password")),
    h("p", { class: "error", hidden: true }),
    h("button", { type: "submit" }, "Buka"),
    h(
      "button",
      {
        type: "button",
        class: "link",
        onclick: () => {
          if (!confirm("Hubungkan ulang dengan token? Token yang tersimpan di perangkat ini akan dihapus.")) return;
          forgetDevice();
          showSetup();
        },
      },
      "Lupa PIN / ganti token",
    ),
  );
  app.replaceChildren(form);
  form.querySelector("input").focus();
}

async function connect(store) {
  busy("Memuat data master…");
  try {
    const keys = Object.keys(M.FILES);
    const files = await Promise.all(keys.map((key) => store.read(M.FILES[key])));
    const texts = {};
    state.shas = {};
    state.dirty.clear();
    keys.forEach((key, i) => {
      if (files[i]) {
        texts[key] = files[i].text;
        state.shas[key] = files[i].sha;
      } else state.dirty.add(key); // file yang belum ada dibuat sekali
    });
    state.master = M.parseMaster(texts);
    state.store = store;
  } finally {
    busy();
  }
  state.lastActivity = Date.now();
  if (state.dirty.size) scheduleSave(0);
  if (!M.normalizeNpwp(state.master.settings.npwpPenjual)) {
    state.view = "master";
    state.tab = "settings";
  }
  render();
}

function checkIdle() {
  if (!DEMO && state.master && Date.now() - state.lastActivity > IDLE_LOCK_MS) lock(true);
}

async function lock(auto = false) {
  if (!state.master) return;
  if (state.dirty.size) await saveNow();
  if (state.dirty.size) {
    if (auto) return; // jangan mengunci otomatis kalau masih ada perubahan yang gagal disimpan
    if (!confirm("Ada perubahan data master yang belum tersimpan. Tetap kunci?")) return;
  }
  Object.assign(state, { store: null, master: null, shas: {}, invoices: [], fakturs: [], coretax: [], exportInfo: null, lastExport: null, filter: null, view: "main", filename: "" });
  state.dirty.clear();
  // Dialog (Lihat PDF, cari kode barang) ada di luar #app, jadi ditutup juga supaya isinya tidak tampil di layar PIN
  for (const dialog of document.querySelectorAll(".dialog")) dialog.remove();
  showUnlock(auto ? "Aplikasi dikunci otomatis karena lama tidak dipakai." : "");
}

// ---------- menyimpan data master ----------

let saveTimer = 0;

function markDirty(key) {
  state.dirty.add(key);
  scheduleSave();
}

function scheduleSave(delay = 1200) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, delay);
  renderStatus();
}

async function saveNow() {
  if (state.saving || !state.store) return;
  clearTimeout(saveTimer);
  state.saving = true;
  state.saveError = "";
  renderStatus();
  try {
    for (const key of [...state.dirty]) {
      state.dirty.delete(key); // perubahan baru selama menyimpan akan menandai ulang
      try {
        await writeFile(key);
      } catch (err) {
        state.dirty.add(key);
        throw err;
      }
    }
  } catch (err) {
    state.saveError = err.message;
  } finally {
    state.saving = false;
    renderStatus();
    if (state.dirty.size && !state.saveError) scheduleSave();
  }
}

async function writeFile(key) {
  const path = M.FILES[key];
  const message = `Perbarui ${path}`;
  try {
    state.shas[key] = await state.store.write(path, M.serializeMaster(state.master, key), state.shas[key], message);
  } catch (err) {
    if (err.status !== 409) throw err;
    // File diubah dari perangkat lain: ambil versi terbaru, gabungkan, lalu simpan lagi.
    const remote = await state.store.read(path);
    mergeRemote(key, remote?.text ?? "");
    state.shas[key] = await state.store.write(path, M.serializeMaster(state.master, key), remote?.sha, message);
  }
}

function mergeRemote(key, text) {
  const remote = M.parseMaster({ [key]: text });
  const m = state.master;
  if (key === "customers") {
    for (const c of remote.customers) if (!m.customers.some((x) => customerKey(x.name) === customerKey(c.name))) m.customers.push(c);
  } else if (key === "items") m.items = { ...remote.items, ...m.items };
  else if (key === "units") m.units = { ...remote.units, ...m.units };
  else if (key === "history") {
    for (const r of remote.history) if (!m.history.some((x) => x.number === r.number && x.exportedAt === r.exportedAt && x.batch === r.batch)) m.history.push(r);
  }
}

function renderStatus() {
  const el = document.getElementById("save-status");
  if (!el) return;
  let level = "ok";
  let text = `Data master tersimpan di ${state.store?.label ?? ""}`;
  if (DEMO) [level, text] = ["warn", "Mode coba: data tidak disimpan dan hilang saat halaman ditutup"];
  else if (state.saveError) [level, text] = ["error", `Gagal menyimpan: ${state.saveError}`];
  else if (state.saving || state.dirty.size) [level, text] = ["info", "Menyimpan data master…"];
  el.className = `save-status ${level}`;
  el.replaceChildren(text, state.saveError ? h("button", { class: "link", onclick: saveNow }, "Coba lagi") : "");
}

// ---------- tampilan utama ----------

function computeSettings() {
  const s = state.master.settings;
  return { trxCode: s.kodeTransaksi || "04", inclusiveRounding: s.pembulatanHargaInclude === "rupiah" ? "rupiah" : "sen" };
}

function computeAll() {
  const settings = computeSettings();
  const exported = M.exportStatus(state.master.history, state.invoices.map((i) => i.number), state.lastExport);
  state.fakturs = state.invoices.map((invoice) => {
    const f = computeFaktur(invoice, state.master, settings);
    const status = exported[invoice.number];
    if (status) {
      // Invoice yang sudah pernah dibuatkan XML tidak boleh ikut XML baru tanpa dipilih dulu: faktur bisa terbit dua kali.
      const where = `${status.previous.exportedAt} (${status.previous.file})`;
      f.exported = { ...status, repeat: Boolean(invoice.repeat) };
      if (status.state === "done") f.checks.push({ level: "ok", message: `Sudah masuk XML ${status.previous.file} (${status.previous.exportedAt})` });
      else if (invoice.repeat) f.checks.push({ level: "info", message: `Dibuat lagi atas pilihanmu. Sebelumnya sudah dibuatkan XML pada ${where}.` });
      else f.checks.push({ level: "error", kind: "duplicate", message: `Sudah pernah dibuatkan XML pada ${where}` });
      f.ready = !f.checks.some((c) => c.level === "error");
    }
    return f;
  });
  if (state.filter && !state.fakturs.some((f) => statusOf(f)[0] === state.filter)) state.filter = null;
  state.exportInfo = computeExport();
}

const sellerOk = () => M.normalizeNpwp(state.master.settings.npwpPenjual) !== null;

/**
 * Susun XML kalau semua faktur siap, lalu baca ulang isinya dan cocokkan dengan yang tampil di layar
 * (rekap) dan dengan format Coretax. Download hanya bisa kalau tidak ada masalah.
 */
function computeExport() {
  const total = state.fakturs.length;
  const ready = state.fakturs.filter((f) => f.ready).length;
  const info = { total, ready, lineCount: state.fakturs.reduce((a, f) => a + f.lines.length, 0), xml: null, problems: [], canExport: false };
  if (!total || ready !== total || !sellerOk()) return info;
  const s = state.master.settings;
  const tin = M.normalizeNpwp(s.npwpPenjual);
  const seller = { tin, idtku: M.normalizeNitku(s.nitkuPenjual, tin) };
  try {
    info.xml = buildXml(seller, state.fakturs, computeSettings());
    info.problems = verifyXml(info.xml, seller, state.fakturs, computeSettings());
    if (!wellFormed(info.xml)) info.problems.push("File XML tidak sah: tidak bisa dibaca sebagai XML");
  } catch (err) {
    info.problems = [err.message];
  }
  info.canExport = info.problems.length === 0;
  return info;
}

/** Dibaca dengan pembaca XML browser, seperti Coretax membaca file impor. */
function wellFormed(xml) {
  try {
    const doc = new DOMParser().parseFromString(xml.slice(xml.indexOf("<")), "application/xml");
    return doc.getElementsByTagName("parsererror").length === 0;
  } catch {
    return false;
  }
}

/** Faktur yang tertahan karena sudah pernah dibuatkan XML dan belum dipilih: hapus atau buat lagi. */
const heldBack = () => state.fakturs.filter((f) => f.exported?.state === "previous" && !f.exported.repeat);

/** Semua invoice di daftar sudah masuk XML yang baru saja di-download. */
const allDone = () => state.fakturs.length > 0 && state.fakturs.every((f) => f.exported?.state === "done");

function render() {
  if (!state.master) return;
  computeAll();
  const y = scrollY;
  app.replaceChildren(topBar(), state.view === "master" ? masterView() : mainView());
  renderStatus();
  scrollTo(0, y);
  // Di HP deretan tab lebih lebar dari layar: geser supaya tab yang aktif terlihat
  const active = app.querySelector(".tabs .active");
  if (active) {
    const tabs = active.parentElement;
    const hidden = active.getBoundingClientRect().right - tabs.getBoundingClientRect().right;
    if (hidden > 0) tabs.scrollLeft += hidden + 12;
  }
}

function go(view) {
  state.view = view;
  state.query = "";
  render();
  scrollTo(0, 0);
}

function topBar() {
  return h(
    "header",
    { class: "topbar" },
    h("div", { class: "brand" }, h("strong", {}, "FP MMM"), h("span", {}, "Invoice → XML Coretax")),
    h(
      "nav",
      {},
      state.view === "master"
        ? h("button", { class: "secondary", onclick: () => go("main") }, "← Invoice")
        : [
            h("button", { class: "secondary", onclick: () => { state.tab = "history"; go("master"); } }, "Riwayat"),
            h("button", { class: "secondary", onclick: () => { if (state.tab === "history") state.tab = "customers"; go("master"); } }, "Data master"),
          ],
      !DEMO && h("button", { class: "secondary", onclick: () => lock() }, "Kunci"),
    ),
    h("div", { id: "save-status", class: "save-status" }),
  );
}

function mainView() {
  return h(
    "main",
    {},
    h(
      "label",
      { class: "upload" },
      h("input", {
        type: "file",
        accept: "application/pdf,.pdf",
        multiple: true,
        onchange: (e) => {
          const files = [...e.target.files];
          e.target.value = "";
          addPdfs(files);
        },
      }),
      h("strong", {}, "Pilih PDF invoice"),
      h("span", {}, "Bisa beberapa file sekaligus. PDF dibaca di perangkat ini saja, tidak di-upload ke mana pun."),
      h("span", {}, "Faktur pajak yang sudah terbit di Coretax juga bisa dipilih di sini, untuk dicocokkan dengan invoicenya."),
    ),
    state.coretax.length > 0 && coretaxPanel(),
    state.fakturs.length > 1 && statusChips(),
    state.fakturs.length
      ? state.fakturs.map((f, i) => (!state.filter || statusOf(f)[0] === state.filter) && invoiceCard(state.invoices[i], f))
      : !state.coretax.length && h("p", { class: "empty" }, "Belum ada invoice."),
    state.fakturs.length > 0 && exportPanel(),
    state.fakturs.length > 0 && exportBar(),
    codeDatalist(),
  );
}

async function addPdfs(files) {
  for (const file of files) {
    busy(`Membaca ${file.name}…`);
    try {
      // Isi PDF disimpan (di memori saja) untuk tombol Lihat PDF. PDF.js mengambil alih data yang diberikan
      // kepadanya, jadi yang dibaca adalah salinannya.
      const bytes = new Uint8Array(await file.arrayBuffer());
      const pages = await extractPages(pdfjs, bytes.slice(), { disableFontFace: true });
      // PDF faktur pajak dari Coretax: bukan invoice, tapi untuk dicocokkan dengan invoice atau Riwayat
      const issued = readCoretaxFakturs(pages);
      if (issued.length) {
        for (const faktur of issued) {
          state.coretax = state.coretax.filter((c) => c.faktur.ref !== faktur.ref);
          state.coretax.push({ file: file.name, faktur });
        }
        continue;
      }
      const { invoices, warnings } = parseInvoices(pages);
      if (!invoices.length) toast(`${file.name}: tidak ada invoice yang terbaca`, "error");
      for (const invoice of invoices) {
        if (state.invoices.some((x) => x.number === invoice.number)) {
          toast(`${invoice.number} sudah ada di daftar`);
          continue;
        }
        invoice.warnings.push(...warnings);
        invoice.source = { name: file.name, bytes };
        state.invoices.push(invoice);
      }
    } catch (err) {
      toast(`${file.name}: gagal dibaca (${err.message})`, "error");
    }
  }
  busy();
  state.invoices.sort((a, b) => a.number.localeCompare(b.number));
  render();
}

/** [level, label] status faktur seperti di kartu invoice. */
function statusOf(f) {
  const errors = f.checks.filter((c) => c.level === "error");
  if (errors.length) return ["error", errors.every((c) => c.kind === "duplicate") ? "Sudah pernah dibuat" : "Belum lengkap"];
  if (f.checks.some((c) => c.level === "warn")) return ["warn", "Perlu dicek"];
  if (f.exported?.state === "done") return ["ok", "Sudah di-download"];
  return ["ok", "Siap"];
}

/** Ringkasan status di atas daftar; diklik untuk hanya menampilkan invoice dengan status itu. */
function statusChips() {
  const levels = state.fakturs.map((f) => statusOf(f)[0]);
  const chip = (key, label) => {
    const count = key ? levels.filter((l) => l === key).length : levels.length;
    if (key && !count) return null;
    const active = state.filter === key;
    return h("button", { type: "button", class: `chip ${key ?? "all"}${active ? " active" : ""}`, "aria-pressed": String(active), onclick: () => { state.filter = key; render(); } }, `${label} `, h("strong", {}, count));
  };
  return h("div", { class: "chips", role: "group", "aria-label": "Saring invoice menurut status" }, chip(null, "Semua"), chip("ok", "Siap"), chip("warn", "Perlu dicek"), chip("error", "Belum siap"));
}

// ---------- cocokkan dengan faktur Coretax ----------

/** Faktur buatan aplikasi untuk nomor referensi ini: dari daftar (lengkap dengan baris), atau total dari Riwayat. */
function oursFor(ref) {
  const f = state.fakturs.find((x) => x.number === ref);
  if (f) return { from: "list", npwp: f.customer?.npwp, nitku: f.customer?.nitku, totals: f.totals, lines: f.lines };
  const done = state.master.history.filter((r) => r.number === ref).at(-1);
  if (done) return { from: "history", done, totals: done };
  return null;
}

/** Hasil pencocokan PDF faktur Coretax dengan invoice di daftar, atau dengan Riwayat kalau invoicenya sudah tidak di daftar. */
function coretaxPanel() {
  const show = (r, value) => (r.kind === "money" ? num(value) : r.kind === "npwp" ? mask(value) : String(value));
  const sorted = [...state.coretax].sort((a, b) => a.faktur.ref.localeCompare(b.faktur.ref));
  const results = sorted.map(({ file, faktur }) => {
    const ours = oursFor(faktur.ref);
    const rows = ours ? compareCoretax(faktur, ours) : [];
    const diffs = rows.filter((r) => !r.ok);
    const [level, label] = !ours ? ["warn", "Invoice tidak ditemukan"] : !rows.length ? ["warn", "Tidak ada angka"] : diffs.length ? ["error", `${diffs.length} beda`] : ["ok", "Cocok"];
    return { file, faktur, ours, rows, diffs, level, label };
  });
  const ok = results.filter((r) => r.level === "ok").length;
  return h(
    "section",
    { class: "card coretax", id: "coretax" },
    h(
      "div",
      { class: "export-head" },
      h("h2", {}, "Cocokkan dengan faktur Coretax"),
      h("button", { type: "button", class: "link", onclick: () => { state.coretax = []; render(); } }, "Hapus hasil"),
    ),
    h("p", { class: "muted" }, `${ok} dari ${results.length} faktur Coretax sama dengan yang dibuat aplikasi. Dicocokkan lewat nomor Referensi.`),
    results.map(({ file, faktur, ours, rows, diffs, level, label }) =>
      h(
        "div",
        { class: `match ${level}` },
        h(
          "header",
          {},
          h("div", {}, h("strong", {}, faktur.ref), h("small", {}, `Faktur ${faktur.number || "?"} · ${faktur.buyerName || "nama pembeli tidak terbaca"} · ${file}`)),
          h("span", { class: `badge ${level}` }, label),
        ),
        !ours && h("p", { class: "muted" }, "Invoice dengan nomor ini tidak ada di daftar maupun di Riwayat. Pilih juga PDF invoicenya."),
        ours && !rows.length && h("p", { class: "muted" }, "Riwayat XML ini dibuat sebelum angka rekap disimpan. Pilih juga PDF invoicenya untuk mencocokkan."),
        rows.length > 0 && h("p", { class: "muted" }, ours.from === "list"
          ? `${rows.length} hal dicek dengan invoice di daftar: NPWP dan NITKU pembeli, total, dan tiap baris barang.`
          : `${rows.length} total dicek dengan Riwayat (${ours.done.file}, ${ours.done.exportedAt}). Pilih juga PDF invoicenya untuk mencocokkan NPWP dan tiap baris barang.`),
        diffs.length > 0 &&
          h(
            "table",
            { class: "match-diffs" },
            h("thead", {}, h("tr", {}, h("th", {}), h("th", {}, "Aplikasi"), h("th", {}, "Coretax"))),
            h("tbody", {}, diffs.map((r) => h("tr", {}, h("th", { scope: "row" }, r.label), h("td", {}, show(r, r.ours)), h("td", {}, show(r, r.theirs))))),
          ),
      )),
  );
}

/** Kartu yang sudah siap dilipat jadi satu baris; yang perlu perhatian terbuka. */
function invoiceCard(invoice, f) {
  const errors = f.checks.filter((c) => c.level === "error").length;
  const warnings = f.checks.filter((c) => c.level === "warn").length;
  const [level, label] = statusOf(f);
  const unread = f.lines.filter((l) => l.incomplete).length; // tidak bisa jadi baris faktur: hapus kalau bukan barang
  const incomplete = f.lines.filter((l) => !l.incomplete && (!isCode(l.code) || !isUnit(l.unit))).length;
  const key = `card:${f.number}`;
  const open = state.open[key] ?? level !== "ok";
  const header = h(
    "header",
    {},
    h("button", { type: "button", class: "icon toggle", "aria-expanded": String(open), "aria-label": `${open ? "Lipat" : "Buka"} ${f.number}`, onclick: () => { state.open[key] = !open; render(); } }, open ? "▾" : "▸"),
    h("div", {}, h("strong", {}, f.number), h("small", {}, `${dateText(f.date)} · ${invoice.buyerName}${open ? "" : ` · ${f.lines.length} baris · PPN ${num(toRupiah(f.totals.vatSen) * 100)}`}`)),
    h("span", { class: `badge ${level}` }, label),
    h("button", { class: "icon", title: "Hapus dari daftar", "aria-label": `Hapus ${f.number} dari daftar`, onclick: () => removeInvoice(f.number) }, "✕"),
  );
  if (!open) return h("article", { class: `invoice ${level} folded`, id: `inv-${f.number}` }, header);
  return h(
    "article",
    { class: `invoice ${level}`, id: `inv-${f.number}` },
    header,
    f.exported?.state === "previous" && repeatBox(invoice, f),
    h(
      "div",
      { class: "card-tools" },
      h("button", { type: "button", class: "secondary small", onclick: () => openPdfView(invoice, f) }, "Lihat PDF"),
      h("small", { class: "muted" }, `${invoice.source?.name ?? ""}${invoice.pdfPages?.length ? ` · hal. ${invoice.pdfPages.join(", ")}` : ""}`),
    ),
    buyerBlock(invoice, f),
    details(`checks:${f.number}`, errors + warnings > 0, `Pemeriksaan (${f.checks.length})`,
      h("ul", { class: "checks" }, f.checks.map((c) => h("li", { class: c.level }, c.message)))),
    details(`lines:${f.number}`, incomplete + unread > 0 || f.flags.lines.length > 0,
      [
        `${f.lines.length} baris barang`,
        f.removed.length && `${f.removed.length} dihapus`,
        unread && `${unread} tidak bisa dipakai`,
        incomplete && `${incomplete} belum lengkap`,
      ].filter(Boolean).join(" · "),
      f.lines.map((line) => lineRow(invoice, f, line))),
    removedBlock(invoice),
    h(
      "dl",
      { class: "totals" },
      h("dt", {}, "DPP"), h("dd", {}, num(f.totals.taxBaseSen)),
      h("dt", {}, "DPP Nilai Lain"), h("dd", {}, num(f.totals.otherTaxBaseSen)),
      h("dt", {}, "PPN"), h("dd", {}, num(f.totals.vatSen)),
    ),
  );
}

/** Hapus satu baris barang (urutan `pos`) dari faktur, mis. catatan yang terbaca sebagai barang; bisa dikembalikan. */
function removeLine(invoice, pos) {
  invoice.removed = [...new Set([...(invoice.removed ?? []), pos])].sort((a, b) => a - b);
  state.open[`card:${invoice.number}`] = true; // kartu tetap terbuka walau sekarang sudah siap
  render();
  toast(`Baris ${pos} dihapus dari faktur ${invoice.number}. Bisa dikembalikan di kartunya.`);
}

function restoreLine(invoice, pos) {
  invoice.removed = (invoice.removed ?? []).filter((x) => x !== pos);
  state.open[`card:${invoice.number}`] = true;
  render();
}

/** Baris yang dihapus dari faktur, dengan tombol untuk mengembalikannya. */
function removedBlock(invoice) {
  if (!invoice.removed?.length) return null;
  return h(
    "div",
    { class: "removed-lines" },
    h("strong", {}, "Dihapus dari faktur"),
    invoice.removed.map((pos) => {
      const l = invoice.lines[pos - 1];
      return h(
        "div",
        {},
        h("span", { class: "no" }, pos),
        h("span", {}, l?.name || "(tanpa nama)", l?.total != null ? ` · ${num(Math.round(l.total * 100))}` : ""),
        h("button", { type: "button", class: "link", onclick: () => restoreLine(invoice, pos) }, "Kembalikan"),
      );
    }),
  );
}

function removeInvoice(number) {
  removeInvoices([number]);
}

function removeInvoices(numbers) {
  state.invoices = state.invoices.filter((x) => !numbers.includes(x.number));
  render();
}

/**
 * Invoice yang sudah pernah dibuatkan XML: harus dipilih dulu, supaya faktur tidak terbit dua kali di Coretax.
 * Setelah dipilih "tetap buat lagi", pilihan itu bisa dibatalkan.
 */
function repeatBox(invoice, f) {
  const { previous, repeat } = f.exported;
  const history = h("button", { type: "button", class: "link", onclick: () => showInHistory(invoice.number) }, "Lihat di Riwayat");
  if (repeat) {
    return h(
      "div",
      { class: "repeat chosen" },
      h("p", {}, `Akan dibuatkan XML lagi atas pilihanmu. Sebelumnya: ${previous.file} (${previous.exportedAt}). `, history),
      h("button", { type: "button", class: "link", onclick: () => { delete invoice.repeat; render(); } }, "Batalkan, jangan buat lagi"),
    );
  }
  return h(
    "div",
    { class: "repeat" },
    h("strong", {}, "Invoice ini sudah pernah dibuatkan XML"),
    h("p", {}, `${previous.file} · ${previous.exportedAt} · `, history),
    h("p", {}, "Kalau XML itu sudah diimpor ke Coretax, membuatnya lagi akan menerbitkan faktur ganda. Buat lagi hanya kalau XML sebelumnya gagal atau belum diimpor."),
    h(
      "div",
      { class: "row" },
      h("button", { type: "button", class: "secondary", onclick: () => removeInvoice(invoice.number) }, "Hapus dari daftar"),
      h("button", { type: "button", class: "danger", onclick: () => { invoice.repeat = true; render(); } }, "Tetap buat lagi"),
    ),
  );
}

/** Buka Riwayat dengan pencarian nomor invoice ini. */
function showInHistory(number) {
  state.tab = "history";
  state.view = "master";
  state.query = number;
  render();
  scrollTo(0, 0);
}

function buyerBlock(invoice, f) {
  if (f.customer) {
    const trx = f.trxCode !== (state.master.settings.kodeTransaksi || "04") ? ` · kode transaksi ${f.trxCode}` : "";
    return h("p", { class: "buyer" }, "NPWP pembeli ", h("span", { class: "mono" }, mask(f.customer.npwp)), trx);
  }
  const form = h(
    "form",
    {
      class: "buyer-form",
      onsubmit: (e) => {
        e.preventDefault();
        const d = formData(form);
        const npwp = M.normalizeNpwp(d.npwp);
        if (!npwp) return formError(form, "NPWP harus 16 digit angka.");
        const nitku = M.normalizeNitku(d.nitku, npwp);
        if (!nitku) return formError(form, "NITKU harus 22 digit angka, atau kosongkan untuk kantor pusat.");
        M.upsertCustomer(state.master, { name: invoice.buyerName, npwp, nitku });
        markDirty("customers");
        render();
      },
    },
    h("p", {}, "Pembeli ", h("strong", {}, invoice.buyerName), " belum ada di data master."),
    h(
      "div",
      { class: "row" },
      h("input", { name: "npwp", placeholder: "NPWP 16 digit", inputmode: "numeric", autocomplete: "off", required: true }),
      h("input", { name: "nitku", placeholder: "NITKU (kosong = pusat)", inputmode: "numeric", autocomplete: "off" }),
      h("button", { type: "submit" }, "Simpan"),
    ),
    state.master.customers.length > 0 &&
      h(
        "label",
        { class: "muted" },
        "Atau, kalau penulisan namanya beda dengan data master: ",
        h(
          "select",
          { onchange: (e) => useExistingCustomer(invoice.buyerName, e.target.value) },
          h("option", { value: "" }, "pilih pelanggan yang sama…"),
          [...state.master.customers].sort(byName).map((c) => h("option", { value: c.name }, c.name)),
        ),
      ),
    h("p", { class: "error", hidden: true }),
  );
  return form;
}

function useExistingCustomer(invoiceName, existingName) {
  const c = state.master.customers.find((x) => x.name === existingName);
  if (!c) return;
  M.upsertCustomer(state.master, { name: invoiceName, npwp: c.npwp, nitku: c.nitku, trxCode: c.trxCode });
  markDirty("customers");
  render();
}

/**
 * Satu baris faktur. Baris yang tidak bisa dipakai (angkanya tidak terbaca, tanpa nama, atau berisi label LUNAS)
 * ditandai dan punya tombol hapus yang jelas; baris lain bisa dihapus lewat tombol kecil. Baris biaya kirim
 * bukan baris invoice (tanpa `pos`), jadi tidak bisa dihapus.
 */
function lineRow(invoice, f, line) {
  const complete = isCode(line.code) && isUnit(line.unit);
  const bad = line.pos != null && f.flags.lines.includes(line.pos - 1);
  return h(
    "div",
    { class: `line${complete ? "" : " missing"}${bad ? " bad" : ""}` },
    h(
      "div",
      { class: "line-name" },
      h("span", { class: "no" }, line.pos ?? ""),
      h("span", {}, line.name || h("em", { class: "muted" }, "(tanpa nama)")),
      line.pos != null && h("button", {
        type: "button",
        class: line.incomplete ? "danger small line-remove" : "link line-remove",
        title: "Hapus baris ini dari faktur",
        "aria-label": `Hapus baris ${line.pos} dari faktur`,
        onclick: () => removeLine(invoice, line.pos),
      }, line.incomplete ? "Hapus baris ini" : "Hapus"),
    ),
    line.issues.length > 0 && h("p", { class: "line-issue" }, line.issues.join("; "), line.incomplete ? ". Kalau ini bukan barang, hapus baris ini." : ""),
    // Baris yang tidak bisa dipakai belum bisa dihitung atau diberi kode; pilihannya hanya dihapus.
    !line.incomplete && h(
      "div",
      { class: "line-calc" },
      `${qtyText(line.qty)} ${line.invoiceUnit} × ${num(line.priceSen)}`,
      line.discountSen ? ` − diskon ${num(line.discountSen)}` : "",
      ` = DPP ${num(line.taxBaseSen)} · PPN ${num(line.vatSen)}`,
    ),
    !line.incomplete && h(
      "div",
      { class: "line-inputs" },
      h("input", {
        class: isCode(line.code) ? "" : "invalid",
        value: line.code,
        placeholder: "Kode barang",
        inputmode: "numeric",
        maxlength: "6",
        list: "kode-barang",
        "aria-label": `Kode barang Coretax untuk ${line.name}`,
        onchange: (e) => setItemCode(line, e.target.value),
      }),
      h("button", {
        type: "button",
        class: "secondary",
        "aria-label": `Cari kode barang untuk ${line.name}`,
        onclick: () => openCodeSearch({ itemName: line.name, onPick: (code) => setItemCode(line, code) }),
      }, "Cari"),
      unitSelect({ value: line.unit, invalid: !isUnit(line.unit), onChange: (value) => setLineUnit(line, value) }),
    ),
  );
}

// ---------- lihat PDF invoice ----------

/** "2026-10-30" → "30 Okt 2026", seperti tertulis di invoice. */
function shortDate(iso) {
  if (!iso) return "tidak terbaca";
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("id-ID", { day: "2-digit", month: "short", year: "numeric" });
}

/**
 * Halaman PDF asli di samping yang dibaca aplikasi. Bagian yang dibaca diberi tanda kuning dan baris barang
 * bernomor, jadi baris di PDF yang tidak bertanda kelihatan tidak terbaca.
 */
function openPdfView(invoice, f) {
  if (!invoice.source) return toast("PDF invoice ini tidak tersedia. Pilih ulang PDF-nya.", "error");
  const pages = h("div", { class: "pdf-pages" }, h("p", { class: "muted" }, "Memuat PDF…"));
  const zoom = h("button", {
    type: "button",
    class: "secondary small",
    "aria-pressed": "false",
    onclick: () => {
      const on = pages.classList.toggle("zoom");
      zoom.textContent = on ? "Perkecil" : "Perbesar";
      zoom.setAttribute("aria-pressed", String(on));
    },
  }, "Perbesar");
  const onKey = (e) => e.key === "Escape" && close();
  const close = () => {
    dialog.remove();
    removeEventListener("keydown", onKey);
  };
  const dialog = h(
    "div",
    { class: "dialog pdf-view", role: "dialog", "aria-modal": "true", "aria-label": `PDF invoice ${invoice.number}`, onclick: (e) => e.target === dialog && close() },
    h(
      "div",
      { class: "dialog-box" },
      h(
        "header",
        {},
        h("div", {}, h("strong", {}, `Invoice ${invoice.number}`), h("small", {}, `${invoice.source.name} · hal. ${invoice.pdfPages.join(", ")}`)),
        zoom,
        h("button", { type: "button", class: "icon", "aria-label": "Tutup", onclick: close }, "✕"),
      ),
      h("div", { class: "pdf-body" }, pages, readPanel(invoice, f)),
    ),
  );
  addEventListener("keydown", onKey);
  document.body.append(dialog);
  renderPdfPages(invoice, pages, f.flags).catch((err) => pages.replaceChildren(h("p", { class: "error" }, `PDF gagal ditampilkan: ${err.message}`)));
}

/** Apakah bagian yang ditandai ini bermasalah menurut pemeriksaan (baris barang, ringkasan, atau kop). */
function isBad(m, flags) {
  if (m.kind === "line") return flags.lines.includes(Number(m.label) - 1);
  return flags[m.kind]?.includes(m.key) ?? false;
}

async function renderPdfPages(invoice, box, flags) {
  // Huruf digambar sebagai garis (disableFontFace), karena aturan keamanan aplikasi tidak mengizinkan font dari luar file.
  const task = pdfjs.getDocument({ data: invoice.source.bytes.slice(), isEvalSupported: false, disableFontFace: true, verbosity: 0 });
  try {
    const doc = await task.promise;
    const width = Math.max(320, box.clientWidth);
    const out = [];
    for (const number of invoice.pdfPages) {
      const page = await doc.getPage(number);
      const base = page.getViewport({ scale: 1 }); // sudah diputar seperti tampilan invoice
      // Digambar lebih besar dari lebar layar supaya tetap tajam saat diperbesar 2×
      const viewport = page.getViewport({ scale: (width / base.width) * Math.min(4, 2 * (devicePixelRatio || 1)) });
      const canvas = h("canvas", { width: Math.ceil(viewport.width), height: Math.ceil(viewport.height), role: "img", "aria-label": `Halaman ${number}` });
      await page.render({ canvas, viewport }).promise;
      const removed = new Set(invoice.removed ?? []);
      out.push(h("div", { class: "pdf-page" }, canvas, (invoice.marks ?? []).filter((m) => m.page === number).map((m) =>
        markEl({ ...m, bad: isBad(m, flags), removed: m.kind === "line" && removed.has(Number(m.label)) }, base))));
    }
    box.replaceChildren(...out);
  } finally {
    await task.destroy();
  }
}

/** Tanda di atas halaman, dalam persen ukuran halaman supaya ikut membesar saat diperbesar. */
function markEl(m, base) {
  const pad = 1.5; // pt
  const el = h("div", { class: `pdf-mark${m.removed ? " removed" : m.bad ? " bad" : ""}` }, m.label && h("span", {}, m.label));
  Object.assign(el.style, {
    left: `${((m.x0 - pad) / base.width) * 100}%`,
    top: `${((m.top - pad / 2) / base.height) * 100}%`,
    width: `${((m.x1 - m.x0 + 2 * pad) / base.width) * 100}%`,
    height: `${((m.bottom - m.top + pad) / base.height) * 100}%`,
  });
  return el;
}

/** Teks dan angka persis seperti yang dibaca dari PDF, disusun seperti invoice supaya mudah dibandingkan. */
function readPanel(invoice, f) {
  const s = invoice.summary ?? {};
  const n = (v) => (v == null ? "–" : v.toLocaleString("en-US", { maximumFractionDigits: 4 })); // seperti di invoice: 2,100,000
  const printed = invoice.pages.length ? `${invoice.pages.map((p) => p.index).join(", ")} dari ${invoice.pages[0].of}` : "tidak terbaca";
  const summaryRows = [["Sub Total", "subTotal"], ["Discount", "discount"], ["PPN", "ppn"], ["Biaya Kirim", "shipping"], ["Total", "total"]];
  const flags = f.flags;
  const bad = (group, key) => (flags[group].includes(key) ? "bad" : null);
  const flagged = flags.lines.length + flags.summary.length + flags.header.length > 0;
  const removed = new Set(invoice.removed ?? []);
  return h(
    "section",
    { class: "pdf-read" },
    h("h3", {}, "Yang dibaca aplikasi"),
    h("p", { class: "muted" }, "Bagian PDF yang dibaca diberi tanda kuning; nomor baris barang sama dengan tabel di bawah. Kalau ada baris di PDF yang tidak bertanda, baris itu tidak terbaca."),
    flagged && h("p", { class: "bad-note" }, "Tanda merah = bagian yang bermasalah menurut Pemeriksaan di kartu invoice."),
    removed.size > 0 && h("p", { class: "muted" }, "Tanda abu-abu = baris yang dihapus dari faktur."),
    h(
      "dl",
      { class: "read-head" },
      h("dt", {}, "Nomor"), h("dd", {}, invoice.number),
      h("dt", {}, "Tgl Faktur"), h("dd", {}, shortDate(invoice.date)),
      h("dt", {}, "Kepada"), h("dd", { class: bad("header", "buyer") }, invoice.buyerName || "tidak terbaca"),
      h("dt", {}, "Kontak"), h("dd", {}, invoice.contact || "–"),
      h("dt", {}, "No Po"), h("dd", {}, invoice.poNumber || "–"),
      h("dt", {}, "Halaman"), h("dd", {}, printed),
      h("dt", {}, "NPWP"),
      h("dd", {}, f.customer ? [h("span", { class: "mono" }, mask(f.customer.npwp)), h("small", {}, " dari data master")] : h("small", {}, "pembeli belum ada di data master")),
    ),
    h(
      "div",
      { class: "table-scroll" },
      h(
        "table",
        { class: "read-table" },
        h("thead", {}, h("tr", {}, h("th", {}, "No"), h("th", {}, "Kode Barang"), h("th", {}, "Nama Barang"), ["Qty", "Sat", "@Harga", "Disc", "Total Harga"].map((t) => h("th", { class: "num" }, t)))),
        h(
          "tbody",
          {},
          invoice.lines.map((l, i) =>
            h(
              "tr",
              { class: removed.has(i + 1) ? "removed" : bad("lines", i) },
              h("td", {}, h("span", { class: "line-no" }, i + 1)),
              h("td", { class: "mono" }, l.code || "–"),
              h("td", {}, l.name, removed.has(i + 1) && h("small", { class: "removed-tag" }, "dihapus dari faktur")),
              h("td", { class: "num" }, n(l.qty)),
              h("td", { class: "num" }, l.unit || "–"),
              h("td", { class: "num" }, n(l.price)),
              h("td", { class: "num" }, l.disc || "–"),
              h("td", { class: "num" }, n(l.total)),
            )),
        ),
      ),
    ),
    h("table", { class: "read-table read-summary" }, h("tbody", {}, summaryRows.map(([label, key]) => h("tr", { class: bad("summary", key) }, h("th", { scope: "row" }, label), h("td", { class: "num" }, n(s[key])))))),
  );
}

// ---------- pencarian kode barang ----------

let goodsCodes = null;

/** Kode yang pernah dipakai untuk barang yang namanya mengandung semua kata pencarian. */
function learnedCodes(query) {
  const terms = words(query);
  if (!terms.length) return [];
  const byCode = new Map();
  for (const it of Object.values(state.master.items)) {
    if (!isCode(it.coretaxCode) || !terms.every((t) => fold(it.name).includes(t))) continue;
    if (!byCode.has(it.coretaxCode)) byCode.set(it.coretaxCode, []);
    byCode.get(it.coretaxCode).push(it.name);
  }
  return [...byCode].sort((a, b) => b[1].length - a[1].length).slice(0, 5);
}

async function openCodeSearch({ itemName, onPick }) {
  if (!goodsCodes) {
    busy("Memuat daftar kode barang…");
    try {
      goodsCodes = (await import("../src/kode-barang.js")).GOODS_CODES; // dimuat saat pertama kali dibutuhkan
    } catch (err) {
      return toast(`Daftar kode barang gagal dimuat: ${err.message}`, "error");
    } finally {
      busy();
    }
  }
  const names = new Map(goodsCodes.map(([code, indonesian]) => [code, indonesian]));
  const input = h("input", { type: "search", value: guessQuery(itemName), placeholder: "Nama barang atau angka kode, mis. baut", "aria-label": "Cari kode barang" });
  const results = h("div", { class: "results" });
  const onKey = (e) => e.key === "Escape" && close();
  const close = () => {
    dialog.remove();
    removeEventListener("keydown", onKey);
  };
  const option = (code, title, detail) =>
    h("button", { type: "button", class: "result", onclick: () => { close(); onPick(code); } },
      h("span", { class: "mono" }, code),
      h("span", {}, title, detail && h("small", {}, detail)));
  const update = () => {
    const used = learnedCodes(input.value);
    const found = searchCodes(goodsCodes, input.value);
    results.replaceChildren(
      ...(used.length
        ? [h("h4", {}, "Pernah kamu pakai"), ...used.map(([code, items]) =>
            option(code, names.get(code) ?? "", `untuk ${items.slice(0, 2).join(", ")}${items.length > 2 ? ` dan ${items.length - 2} barang lain` : ""}`))]
        : []),
      h("h4", {}, "Daftar kode barang Coretax"),
      ...(found.length
        ? found.map(([code, indonesian, english]) => option(code, indonesian, english))
        : [h("p", { class: "muted" }, input.value.trim() ? "Tidak ada yang cocok. Coba kata lain, atau kata dalam bahasa Inggris." : "Ketik nama barang atau angka kode.")]),
    );
  };
  input.addEventListener("input", update);
  const dialog = h(
    "div",
    { class: "dialog", role: "dialog", "aria-modal": "true", "aria-label": "Cari kode barang", onclick: (e) => e.target === dialog && close() },
    h(
      "div",
      { class: "dialog-box" },
      h("header", {},
        h("div", {}, h("strong", {}, "Cari kode barang"), h("small", {}, itemName)),
        h("button", { type: "button", class: "icon", "aria-label": "Tutup", onclick: close }, "✕")),
      input,
      results,
    ),
  );
  addEventListener("keydown", onKey);
  document.body.append(dialog);
  update();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length); // kursor di akhir kata awal, siap ditambah
}

function setItemCode(line, value) {
  const code = value.replace(/\D/g, "");
  if (code && !isCode(code)) {
    toast("Kode barang Coretax harus 6 angka", "error");
    return render();
  }
  M.updateItem(state.master, line.itemCode, { coretaxCode: code }, line.name);
  markDirty("items");
  render();
}

function setLineUnit(line, unit) {
  const sat = normalizeUnit(line.invoiceUnit);
  const mapped = sat ? state.master.units[sat] : undefined;
  if (sat && !mapped && unit) {
    state.master.units[sat] = unit; // satuan baru: berlaku untuk semua barang dengan satuan ini
    markDirty("units");
    toast(`Satuan ${sat} sekarang otomatis ${UNIT_NAMES[unit]} untuk semua barang`);
  } else {
    M.updateItem(state.master, line.itemCode, { unit: unit === mapped ? "" : unit }, line.name);
    markDirty("items");
  }
  render();
}

// ---------- rekap ----------

const toRupiah = (sen) => (sen == null ? null : Math.round(sen / 100)); // total faktur di Coretax dibulatkan ke rupiah

// Kolom angka seperti di daftar faktur keluaran Coretax; label ketiga = nama pembanding dengan invoice (f.compared).
// DPP Nilai Lain tidak tercetak di invoice, jadi tidak dibandingkan.
const RECAP_AMOUNTS = [
  ["taxBaseSen", "Harga Jual", "DPP"],
  ["otherTaxBaseSen", "DPP Nilai Lain", null],
  ["vatSen", "PPN", "PPN"],
  ["grossSen", "Harga Jual + PPN", "Total"],
];
const grossOf = (taxBaseSen, vatSen) => (taxBaseSen == null || vatSen == null ? null : taxBaseSen + vatSen);

function recapRow(f) {
  const { discountSen, taxBaseSen, otherTaxBaseSen, vatSen } = f.totals;
  const [level, label] = statusOf(f);
  const removed = f.removed.length ? `${f.removed.length} baris dihapus` : null;
  const adjusted = f.adjusted?.length ? "disesuaikan ke PPN invoice" : null;
  const grossSen = grossOf(taxBaseSen, vatSen);
  return { number: f.number, date: f.date, buyerName: f.buyerName, discountSen, taxBaseSen, otherTaxBaseSen, vatSen, grossSen, compared: f.compared, level, label, removed, adjusted };
}

/** Jumlah per kolom dari angka yang sudah dibulatkan per faktur, seperti total daftar faktur di Coretax. */
function recapTotal(rows, key) {
  return rows.every((r) => r[key] != null) ? rows.reduce((a, r) => a + toRupiah(r[key]), 0) : null;
}

function recapTable(rows, { onPick } = {}) {
  const amountCell = (row, [key, label, compareLabel]) => {
    const value = toRupiah(row[key]);
    if (value == null) return h("td", { class: "num muted", "data-label": label }, "–");
    const c = compareLabel && row.compared?.find((x) => x.label === compareLabel);
    return h(
      "td",
      { class: `num${c?.diff ? " diff" : ""}`, "data-label": label },
      num(value * 100),
      c && h("span", { class: c.diff ? "mark diff" : "mark same", title: c.diff ? "Beda dengan invoice" : "Sama dengan invoice" }, c.diff ? " ≠" : " ✓"),
      c?.diff ? h("small", {}, `invoice ${num(c.want * 100)}`) : null,
      key === "taxBaseSen" && row.discountSen ? h("small", {}, `setelah potongan ${num(row.discountSen)}`) : null,
    );
  };
  return h(
    "div",
    { class: "table-scroll" },
    h(
      "table",
      { class: "recap" },
      h("thead", {}, h("tr", {}, h("th", { class: "no" }, "No"), h("th", {}, "Referensi"), h("th", {}, "Nama Pembeli"), RECAP_AMOUNTS.map(([, label]) => h("th", { class: "num" }, label)))),
      h(
        "tbody",
        {},
        rows.map((r, i) =>
          h(
            "tr",
            {},
            h("td", { class: "no" }, i + 1),
            h(
              "td",
              { class: "ref" },
              onPick ? h("button", { type: "button", class: "link", onclick: () => onPick(r.number) }, r.number) : h("strong", {}, r.number),
              h("small", {}, dateText(r.date)),
              r.level && r.level !== "ok" ? h("small", { class: `status ${r.level}` }, r.label) : null,
              r.removed ? h("small", {}, r.removed) : null,
              r.adjusted ? h("small", { title: "Harga Jual per baris digeser sedikit supaya PPN sama dengan invoice. Rinciannya di kartu invoice." }, r.adjusted) : null,
            ),
            h("td", { class: "name" }, r.buyerName || "–"),
            RECAP_AMOUNTS.map((col) => amountCell(r, col)),
          )),
      ),
      h(
        "tfoot",
        {},
        h(
          "tr",
          {},
          h("td", { class: "no" }),
          h("th", { scope: "row", colspan: 2 }, `Total ${rows.length} faktur`),
          RECAP_AMOUNTS.map(([key, label]) => {
            const total = recapTotal(rows, key);
            return h("td", { class: "num", "data-label": label }, total == null ? "–" : num(total * 100));
          }),
        ),
      ),
    ),
  );
}

/** Salin rekap sebagai tabel (dipisah tab) untuk ditempel di Excel atau chat. Angka tanpa titik supaya terbaca Excel. */
async function copyRecap(rows) {
  const amount = (sen) => (sen == null ? "" : String(toRupiah(sen)));
  const total = (key) => String(recapTotal(rows, key) ?? "");
  const withDiscount = rows.some((r) => r.discountSen);
  const table = [
    ["No", "Referensi", "Tanggal", "Nama Pembeli", "Harga Jual", ...(withDiscount ? ["Potongan Harga"] : []), "DPP Nilai Lain", "PPN", "Harga Jual + PPN"],
    ...rows.map((r, i) => [i + 1, r.number, dateText(r.date), r.buyerName, amount(r.taxBaseSen), ...(withDiscount ? [amount(r.discountSen ?? 0)] : []), amount(r.otherTaxBaseSen), amount(r.vatSen), amount(r.grossSen)]),
    ["", "Total", "", `${rows.length} faktur`, total("taxBaseSen"), ...(withDiscount ? [total("discountSen")] : []), total("otherTaxBaseSen"), total("vatSen"), total("grossSen")],
  ];
  // Sel yang diawali = + - @ dijalankan Excel sebagai rumus saat ditempel; diberi tanda kutip supaya tetap teks
  const cell = (c) => {
    const s = String(c ?? "").replace(/\s+/g, " ").trim();
    return /^[=+\-@]/.test(s) && !/^-?\d+$/.test(s) ? `'${s}` : s;
  };
  const text = table.map((cols) => cols.map(cell).join("\t")).join("\r\n");
  try {
    await navigator.clipboard.writeText(text);
    toast("Rekap disalin. Tempel di Excel atau chat.", "ok");
  } catch {
    toast("Rekap gagal disalin di perangkat ini.", "error");
  }
}

/** Lompat ke kartu invoice; kartu yang terlipat atau tersaring dibuka dulu. */
function scrollToInvoice(number) {
  if (state.filter || !(state.open[`card:${number}`] ?? false)) {
    state.filter = null;
    state.open[`card:${number}`] = true;
    render();
  }
  document.getElementById(`inv-${number}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function clearList() {
  state.invoices = [];
  state.filename = "";
  state.lastExport = null; // daftar baru: invoice yang sudah di-download tadi harus dipilih lagi kalau dimasukkan ulang
  render();
}

/** Apa yang menahan download, atau hasil pemeriksaan XML kalau sudah bisa di-download. */
function exportStatusBlock() {
  const { ready, total, lineCount, problems, canExport } = state.exportInfo;
  if (!sellerOk()) return h("p", { class: "error" }, "Isi dulu NPWP penjual di Data master → Pengaturan.");
  const held = heldBack();
  const others = total - ready - held.length;
  if (held.length || others > 0) {
    return [
      held.length > 0 &&
        h(
          "div",
          { class: "repeat" },
          h("strong", {}, `${held.length} invoice sudah pernah dibuatkan XML: ${held.map((f) => f.number).join(", ")}`),
          h("p", {}, "Supaya faktur tidak terbit dua kali di Coretax, hapus dari daftar. Buat lagi hanya kalau XML sebelumnya gagal atau belum diimpor."),
          held.length > 1 &&
            h(
              "div",
              { class: "row" },
              h("button", { type: "button", class: "secondary", onclick: () => removeInvoices(held.map((f) => f.number)) }, `Hapus ${held.length} invoice ini`),
              h("button", { type: "button", class: "danger", onclick: () => repeatAll(held) }, "Tetap buat lagi semuanya"),
            ),
        ),
      others > 0 && h("p", { class: "muted" }, "Lengkapi faktur yang belum siap, atau hapus dari daftar."),
    ];
  }
  if (!canExport) {
    return h(
      "div",
      { class: "xml-check error" },
      h("strong", {}, "XML tidak bisa dibuat karena isinya tidak sesuai:"),
      h("ul", {}, problems.map((p) => h("li", {}, p))),
      h("small", {}, "Ini seharusnya tidak terjadi. Kirim tangkapan layar ini ke pembuat aplikasi."),
    );
  }
  return [
    h("p", { class: "xml-check ok" }, `XML sudah dibaca ulang dan dicek: ${total} faktur dan ${lineCount} baris barang di file sama persis dengan rekap ini. NPWP, NITKU, kode barang, satuan, dan rumus DPP Nilai Lain serta PPN di setiap baris sesuai format Coretax.`),
    allDone() &&
      h("p", { class: "notice" }, `Daftar ini sudah di-download pada ${state.lastExport.at} (${state.lastExport.file}). Download lagi hanya kalau file itu hilang, dan jangan impor dua kali ke Coretax.`),
  ];
}

function repeatAll(fakturs) {
  if (!confirm(`Buat XML lagi untuk ${fakturs.length} invoice yang sudah pernah dibuatkan XML? Pastikan XML sebelumnya belum diimpor ke Coretax, supaya faktur tidak terbit dua kali.`)) return;
  for (const f of fakturs) {
    const invoice = state.invoices.find((x) => x.number === f.number);
    if (invoice) invoice.repeat = true;
  }
  render();
}

/** Panel di bawah daftar: rekap isi XML, hasil pemeriksaan, nama file, dan pilihan lain. */
function exportPanel() {
  const { total, canExport } = state.exportInfo;
  const rows = state.fakturs.map(recapRow);
  if (!state.filename) state.filename = defaultFilename();
  return h(
    "section",
    { class: "export", id: "rekap" },
    h(
      "div",
      { class: "export-head" },
      h("h2", {}, "Rekap XML"),
      h("button", { type: "button", class: "secondary", onclick: () => copyRecap(rows) }, "Salin rekap"),
    ),
    h("p", { class: "muted" }, `${total} invoice di daftar ini akan masuk ke satu file XML. Setelah impor, cocokkan dengan daftar faktur keluaran di Coretax lewat nomor Referensi.`),
    recapTable(rows, { onPick: scrollToInvoice }),
    h(
      "ul",
      { class: "notes" },
      h("li", {}, "Angka dibulatkan ke rupiah, seperti di daftar faktur Coretax. Harga Jual = DPP, yaitu setelah potongan harga."),
      h("li", {}, "✓ = sama dengan invoice. Klik nomor referensi untuk melihat invoicenya."),
      h("li", {}, "Nama pembeli di Coretax diisi otomatis dari NPWP di data master. Kalau namanya beda dengan rekap ini, cek NPWP pelanggan itu di data master."),
    ),
    exportStatusBlock(),
    field("Nama file", h("input", { value: state.filename, oninput: (e) => (state.filename = e.target.value) })),
    h(
      "div",
      { class: "row" },
      typeof navigator.canShare === "function" && h("button", { class: "secondary", disabled: !canExport, onclick: () => exportXml(true) }, "Bagikan XML…"),
      h("button", { class: "link", onclick: clearList }, "Kosongkan daftar"),
    ),
  );
}

/** Baris ringkas yang selalu terlihat di bawah layar. */
function exportBar() {
  const { ready, total, canExport } = state.exportInfo;
  return h(
    "div",
    { class: "export-bar" },
    h("span", {}, h("strong", {}, `${ready} dari ${total}`), " faktur siap", h("small", {}, `PPN ${num(state.fakturs.reduce((a, f) => a + toRupiah(f.totals.vatSen), 0) * 100)}`)),
    h("button", { type: "button", class: "link", onclick: () => document.getElementById("rekap")?.scrollIntoView({ behavior: "smooth" }) }, "Lihat rekap"),
    h("button", { disabled: !canExport, onclick: () => exportXml(false) }, allDone() ? "Download lagi" : "Download XML"),
  );
}

async function exportXml(share) {
  // Dihitung ulang tepat sebelum download, supaya yang di-download pasti yang baru saja diperiksa.
  const { xml, problems, canExport } = computeExport();
  if (!canExport) {
    render();
    return toast(problems[0] ?? "XML belum bisa dibuat", "error");
  }
  const again = allDone();
  if (again && !confirm(`Daftar ini sudah di-download pada ${state.lastExport.at} (${state.lastExport.file}). Download lagi?\n\nJangan impor dua kali ke Coretax: faktur akan terbit ganda.`)) return;
  const name = (state.filename.trim() || defaultFilename()).replace(/\.xml$/i, "") + ".xml";
  const file = new File([xml], name, { type: "application/xml" });
  if (share) {
    if (!navigator.canShare({ files: [file] })) return toast("Perangkat ini tidak bisa membagikan file, pakai Download.", "error");
    try {
      await navigator.share({ files: [file], title: name });
    } catch (err) {
      if (err.name !== "AbortError") toast(`Gagal membagikan: ${err.message}`, "error");
      return;
    }
  } else {
    const url = URL.createObjectURL(file);
    const link = h("a", { href: url, download: name });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
  }
  // File yang sama persis di-download ulang tidak dicatat lagi di riwayat.
  if (again && xml === state.lastExport.xml) {
    toast(`${name} di-download lagi (isi sama dengan sebelumnya). Jangan impor dua kali ke Coretax.`, "ok");
    return render();
  }
  const at = stamp();
  const batch = String(Date.now()); // satu kelompok riwayat per file XML
  for (const f of state.fakturs) {
    const { discountSen, taxBaseSen, otherTaxBaseSen, vatSen } = f.totals;
    state.master.history.push({ number: f.number, invoiceDate: f.date, buyer: f.buyerName, exportedAt: at, file: name, batch, discountSen, taxBaseSen, otherTaxBaseSen, vatSen });
  }
  markDirty("history");
  state.lastExport = { numbers: state.invoices.map((i) => i.number), xml, at, file: name };
  toast(`${name} dibuat (${state.fakturs.length} faktur), isinya sudah dicek ulang. Rekapnya tersimpan di Riwayat.`, "ok");
  render();
}

function codeDatalist() {
  const codes = new Map();
  for (const it of Object.values(state.master.items)) if (isCode(it.coretaxCode) && !codes.has(it.coretaxCode)) codes.set(it.coretaxCode, it.name);
  return h("datalist", { id: "kode-barang" }, [...codes].sort().map(([code, name]) => h("option", { value: code }, `contoh: ${name}`)));
}

// ---------- data master ----------

let listBuilder = () => [];

function listSection(builder) {
  listBuilder = builder;
  return h("div", { id: "master-list" }, builder());
}

function searchBox(placeholder) {
  return h("input", {
    type: "search",
    class: "search",
    placeholder,
    value: state.query,
    oninput: (e) => {
      state.query = e.target.value;
      document.getElementById("master-list")?.replaceChildren(...listBuilder());
    },
  });
}

function masterView() {
  const m = state.master;
  const tabs = {
    customers: `Pelanggan (${m.customers.length})`,
    items: `Barang (${Object.keys(m.items).length})`,
    units: "Satuan",
    settings: "Pengaturan",
    history: `Riwayat (${historyFiles().length})`,
  };
  const body = { customers: customersTab, items: itemsTab, units: unitsTab, settings: settingsTab, history: historyTab }[state.tab]();
  return h(
    "main",
    { class: "master" },
    h("nav", { class: "tabs" }, Object.entries(tabs).map(([key, label]) =>
      h("button", { class: state.tab === key ? "active" : "", onclick: () => { state.tab = key; state.query = ""; state.importErrors = []; render(); } }, label))),
    body,
    codeDatalist(),
  );
}

/** Riwayat dikelompokkan per file XML, yang terbaru di atas. */
function historyFiles() {
  const files = new Map();
  for (const r of state.master.history) {
    const key = r.batch ? `batch:${r.batch}` : `${r.exportedAt ?? ""}|${r.file ?? ""}`; // riwayat lama belum punya kelompok
    if (!files.has(key)) files.set(key, { key, exportedAt: r.exportedAt ?? "", file: r.file ?? "", rows: [] });
    files.get(key).rows.push(r);
  }
  return [...files.values()].reverse();
}

function historyTab() {
  const files = historyFiles();
  const row = (r) => ({ number: r.number, date: r.invoiceDate, buyerName: r.buyer, discountSen: r.discountSen, taxBaseSen: r.taxBaseSen, otherTaxBaseSen: r.otherTaxBaseSen, vatSen: r.vatSen, grossSen: grossOf(r.taxBaseSen, r.vatSen) });
  return [
    h("p", { class: "muted" }, "XML yang pernah dibuat, dari semua perangkat yang memakai data master ini; yang terbaru di atas. Rekapnya bisa dicocokkan dengan daftar faktur keluaran di Coretax."),
    searchBox("Cari nomor invoice atau nama pembeli"),
    listSection(() => {
      const q = state.query.trim().toUpperCase();
      const matches = (r) => String(r.number ?? "").toUpperCase().includes(q) || String(r.buyer ?? "").toUpperCase().includes(q);
      const shown = files.filter((g) => !q || g.rows.some(matches));
      if (!shown.length) return [h("p", { class: "empty" }, q ? "Tidak ada yang cocok." : "Belum ada XML yang dibuat.")];
      return [
        ...shown.slice(0, 100).map((g, i) => {
          const rows = g.rows.map(row);
          const vat = recapTotal(rows, "vatSen");
          return h(
            "details",
            { class: "row-item history", open: state.open[`riwayat:${g.key}`] ?? (i === 0 || Boolean(q)), ontoggle: (e) => (state.open[`riwayat:${g.key}`] = e.target.open) },
            h("summary", {}, h("span", {}, h("strong", {}, g.file || "(tanpa nama)"), h("small", {}, g.exportedAt)), h("span", { class: "muted" }, `${rows.length} faktur${vat == null ? "" : ` · PPN ${num(vat * 100)}`}`)),
            recapTable(rows),
            rows.some((r) => r.vatSen == null) && h("p", { class: "muted" }, "Angka rekap hanya tersimpan untuk XML yang dibuat sejak fitur rekap ada."),
            h("div", { class: "row" }, h("button", { type: "button", class: "secondary", onclick: () => copyRecap(rows) }, "Salin rekap")),
          );
        }),
        shown.length > 100 && h("p", { class: "muted" }, "Ketik untuk mencari XML lainnya."),
      ];
    }),
  ];
}

function customersTab() {
  return [
    importCustomersBox(),
    searchBox("Cari nama, atau 4 angka terakhir NPWP"),
    listSection(() => {
      const q = state.query.trim().toUpperCase();
      const list = state.master.customers.filter((c) => !q || c.name.toUpperCase().includes(q) || String(c.npwp).endsWith(q)).sort(byName);
      if (!list.length) return [h("p", { class: "empty" }, q ? "Tidak ada yang cocok." : "Belum ada pelanggan.")];
      return [...list.slice(0, 200).map(customerRow), list.length > 200 && h("p", { class: "muted" }, "Ketik untuk mencari pelanggan lainnya.")];
    }),
  ];
}

async function readImportFile(file) {
  if (/\.xls$/i.test(file.name)) throw new Error("file .xls versi lama belum didukung. Simpan dulu sebagai .xlsx atau CSV.");
  return /\.xlsx$/i.test(file.name) ? readXlsxRows(await file.arrayBuffer()) : rowsFromText(await file.text());
}

/**
 * Kotak impor data master: pilih file Excel/CSV (dibaca di perangkat), atau tempel dari Excel.
 * `apply(rows, fromFile)` menyimpan hasilnya dan mengembalikan { count, errors, label }, atau null kalau dibatalkan.
 */
function importBox({ key, open, title, help, placeholder, apply }) {
  const area = h("textarea", { rows: 4, placeholder });
  const finish = (rows, fromFile) => {
    const result = apply(rows, fromFile);
    if (!result) return;
    state.importErrors = result.errors;
    const skipped = result.errors.length ? `, ${result.errors.length} baris dilewati` : "";
    toast(`${result.count} ${result.label} disimpan${skipped}`, result.count && !skipped ? "ok" : "error");
    render();
  };
  return details(
    key,
    open,
    title,
    h("p", { class: "muted" }, help),
    h(
      "label",
      { class: "upload compact" },
      h("input", {
        type: "file",
        accept: ".xlsx,.csv,.txt",
        onchange: async (e) => {
          const [file] = e.target.files;
          e.target.value = "";
          if (!file) return;
          busy(`Membaca ${file.name}…`);
          let rows;
          try {
            rows = await readImportFile(file);
          } catch (err) {
            return toast(`${file.name}: ${err.message}`, "error");
          } finally {
            busy();
          }
          finish(rows, true);
        },
      }),
      h("strong", {}, "Pilih file Excel / CSV"),
      h("span", {}, "Sheet pertama dibaca di perangkat ini, tidak di-upload ke mana pun."),
    ),
    h("p", { class: "muted" }, "Atau salin dari Excel lalu tempel di sini:"),
    area,
    h("button", { onclick: () => finish(rowsFromText(area.value), false) }, "Simpan"),
    state.importErrors.length > 0 && h("ul", { class: "checks" }, state.importErrors.map((e) => h("li", { class: "warn" }, e))),
  );
}

/** Minta konfirmasi sebelum menyimpan hasil impor dari file. */
function confirmImport(count, label, errors) {
  if (!count) return true;
  const skipped = errors.length ? ` (${errors.length} baris dilewati)` : "";
  return confirm(`Ditemukan ${count} ${label}${skipped}. Simpan ke data master?`);
}

function importCustomersBox() {
  return importBox({
    key: "import-customers",
    open: state.master.customers.length === 0,
    title: "Tambah / impor pelanggan",
    help: "Kolom NPWP dan Nama (NITKU boleh jadi kolom ketiga), urutan kolom bebas, baris judul dilewati otomatis. Pelanggan dengan nama yang sama akan diperbarui. Pastikan kolom NPWP di Excel berformat Text supaya 16 angkanya utuh.",
    placeholder: "NPWP [tab] Nama pelanggan — di HP bisa diketik: NPWP;Nama",
    apply: (rows, fromFile) => {
      const { customers, errors } = M.parseCustomerRows(rows);
      if (fromFile && !confirmImport(customers.length, "pelanggan", errors)) return null;
      for (const c of customers) M.upsertCustomer(state.master, c);
      if (customers.length) markDirty("customers");
      return { count: customers.length, errors: customers.length || errors.length ? errors : ["Tidak ada baris yang berisi NPWP 16 digit."], label: "pelanggan" };
    },
  });
}

function importItemsBox() {
  return importBox({
    key: "import-items",
    open: false,
    title: "Impor barang",
    help: "Kolom pertama kode barang seperti di invoice, lalu kode barang Coretax 6 angka. Satuan Coretax (UM.xxxx) dan nama barang boleh ikut. Barang dengan kode yang sama akan diperbarui.",
    placeholder: "Kode barang [tab] Kode Coretax [tab] Nama barang",
    apply: (rows, fromFile) => {
      const { items, errors } = M.parseItemRows(rows);
      if (fromFile && !confirmImport(items.length, "barang", errors)) return null;
      for (const it of items) M.updateItem(state.master, it.code, { coretaxCode: it.coretaxCode, ...(it.unit ? { unit: it.unit } : {}) }, it.name);
      if (items.length) markDirty("items");
      return { count: items.length, errors: items.length || errors.length ? errors : ["Tidak ada baris yang berisi kode barang Coretax 6 angka."], label: "barang" };
    },
  });
}

function customerRow(c) {
  const form = h(
    "form",
    {
      onsubmit: (e) => {
        e.preventDefault();
        const d = formData(form);
        const npwp = M.normalizeNpwp(d.npwp);
        if (!d.name.trim()) return formError(form, "Nama tidak boleh kosong.");
        if (!npwp) return formError(form, "NPWP harus 16 digit angka.");
        const nitku = M.normalizeNitku(d.nitku, npwp);
        if (!nitku) return formError(form, "NITKU harus 22 digit angka, atau kosongkan untuk kantor pusat.");
        M.removeCustomer(state.master, c.name);
        M.upsertCustomer(state.master, { name: d.name.trim(), npwp, nitku, trxCode: d.trxCode });
        markDirty("customers");
        render();
      },
    },
    field("Nama (sesuai tulisan di invoice)", h("input", { name: "name", value: c.name, required: true })),
    field("NPWP", h("input", { name: "npwp", value: c.npwp, inputmode: "numeric", autocomplete: "off", required: true })),
    field("NITKU", h("input", { name: "nitku", value: c.nitku, inputmode: "numeric", autocomplete: "off" })),
    field("Kode transaksi", trxSelect("trxCode", c.trxCode, "Ikut pengaturan")),
    h("p", { class: "error", hidden: true }),
    h(
      "div",
      { class: "row" },
      h("button", { type: "submit" }, "Simpan"),
      h("button", {
        type: "button",
        class: "danger",
        onclick: () => {
          if (!confirm(`Hapus ${c.name} dari data master?`)) return;
          M.removeCustomer(state.master, c.name);
          markDirty("customers");
          render();
        },
      }, "Hapus"),
    ),
  );
  return h("details", { class: "row-item" }, h("summary", {}, h("span", {}, c.name), h("span", { class: "mono muted" }, mask(c.npwp))), form);
}

function itemsTab() {
  return [
    h("p", { class: "muted" }, "Kode barang Coretax dan satuan yang pernah diisi diingat di sini, berdasarkan kode barang di invoice."),
    importItemsBox(),
    searchBox("Cari kode atau nama barang"),
    listSection(() => {
      const q = state.query.trim().toUpperCase();
      const list = Object.entries(state.master.items)
        .filter(([code, it]) => !q || code.toUpperCase().includes(q) || it.name.toUpperCase().includes(q) || it.coretaxCode.includes(q))
        .sort(([a], [b]) => a.localeCompare(b));
      if (!list.length) return [h("p", { class: "empty" }, q ? "Tidak ada yang cocok." : "Belum ada data barang.")];
      return [...list.slice(0, 200).map(([code, it]) => itemRow(code, it)), list.length > 200 && h("p", { class: "muted" }, "Ketik untuk mencari barang lainnya.")];
    }),
  ];
}

function itemRow(code, it) {
  const codeInput = h("input", { name: "coretaxCode", value: it.coretaxCode, inputmode: "numeric", maxlength: "6", list: "kode-barang" });
  const form = h(
    "form",
    {
      onsubmit: (e) => {
        e.preventDefault();
        const d = formData(form);
        const coretaxCode = d.coretaxCode.replace(/\D/g, "");
        if (coretaxCode && !isCode(coretaxCode)) return formError(form, "Kode barang Coretax harus 6 angka.");
        M.updateItem(state.master, code, { coretaxCode, unit: d.unit, opt: d.opt === "B" ? "B" : "" });
        markDirty("items");
        render();
      },
    },
    field(
      "Kode barang Coretax",
      h("div", { class: "code-field" },
        codeInput,
        h("button", {
          type: "button",
          class: "secondary",
          onclick: () => openCodeSearch({ itemName: it.name || code, onPick: (picked) => (codeInput.value = picked) }),
        }, "Cari")),
    ),
    field("Satuan Coretax", unitSelect({ name: "unit", value: it.unit, emptyLabel: "Ikut padanan satuan invoice" })),
    field("Jenis", h("select", { name: "opt" },
      h("option", { value: "A", selected: it.opt !== "B" }, "A - Barang"),
      h("option", { value: "B", selected: it.opt === "B" }, "B - Jasa"))),
    h("p", { class: "error", hidden: true }),
    h(
      "div",
      { class: "row" },
      h("button", { type: "submit" }, "Simpan"),
      h("button", {
        type: "button",
        class: "danger",
        onclick: () => {
          if (!confirm(`Hapus ${code} dari data master?`)) return;
          delete state.master.items[code];
          markDirty("items");
          render();
        },
      }, "Hapus"),
    ),
  );
  return h(
    "details",
    { class: "row-item" },
    h("summary", {}, h("span", {}, h("span", { class: "mono" }, code), " ", it.name), h("span", { class: "mono muted" }, it.coretaxCode || "—")),
    form,
  );
}

function unitsTab() {
  const units = state.master.units;
  const form = h(
    "form",
    {
      class: "row",
      onsubmit: (e) => {
        e.preventDefault();
        const d = formData(form);
        const sat = normalizeUnit(d.sat);
        if (!sat || !d.unit) return;
        units[sat] = d.unit;
        markDirty("units");
        render();
      },
    },
    h("input", { name: "sat", placeholder: "Satuan di invoice, mis. PACK", required: true, autocapitalize: "characters" }),
    unitSelect({ name: "unit" }),
    h("button", { type: "submit" }, "Tambah"),
  );
  return [
    h("p", { class: "muted" }, "Satuan di invoice otomatis diubah menjadi satuan Coretax sesuai daftar ini."),
    Object.entries(units)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([sat, unit]) => h("div", { class: "unit-row" }, h("span", { class: "mono" }, sat),
        unitSelect({ value: unit, onChange: (value) => { if (value) { units[sat] = value; markDirty("units"); render(); } } }))),
    h("h3", {}, "Tambah padanan satuan"),
    form,
  ];
}

function settingsTab() {
  const s = state.master.settings;
  const form = h(
    "form",
    {
      class: "card",
      onsubmit: (e) => {
        e.preventDefault();
        const d = formData(form);
        const npwp = M.normalizeNpwp(d.npwpPenjual);
        if (!npwp) return formError(form, "NPWP penjual harus 16 digit angka.");
        const nitku = M.normalizeNitku(d.nitkuPenjual, npwp);
        if (!nitku) return formError(form, "NITKU penjual harus 22 digit angka, atau kosongkan.");
        Object.assign(s, {
          npwpPenjual: npwp,
          nitkuPenjual: nitku,
          kodeTransaksi: d.kodeTransaksi,
          pembulatanHargaInclude: d.pembulatanHargaInclude,
          namaFile: d.namaFile.trim() || M.DEFAULT_MASTER_SETTINGS.namaFile,
        });
        markDirty("settings");
        state.filename = "";
        toast("Pengaturan disimpan", "ok");
        render();
      },
    },
    h("h3", {}, "Penjual"),
    field("NPWP penjual (16 digit)", h("input", { name: "npwpPenjual", value: s.npwpPenjual, inputmode: "numeric", autocomplete: "off", required: true })),
    field("NITKU penjual", h("input", { name: "nitkuPenjual", value: s.nitkuPenjual, inputmode: "numeric", autocomplete: "off" }), "Kosongkan untuk kantor pusat (NPWP + 000000)."),
    h("h3", {}, "Faktur"),
    field("Kode transaksi default", trxSelect("kodeTransaksi", s.kodeTransaksi)),
    field(
      "Harga yang sudah termasuk PPN dibagi 1,11, lalu dibulatkan ke",
      h("select", { name: "pembulatanHargaInclude" },
        h("option", { value: "sen", selected: s.pembulatanHargaInclude !== "rupiah" }, "Sen (2 angka desimal)"),
        h("option", { value: "rupiah", selected: s.pembulatanHargaInclude === "rupiah" }, "Rupiah penuh")),
    ),
    field("Nama file XML", h("input", { name: "namaFile", value: s.namaFile }), "{DD} = tanggal, {MM} = bulan, {YYYY} = tahun saat file dibuat."),
    h("p", { class: "error", hidden: true }),
    h("button", { type: "submit" }, "Simpan pengaturan"),
  );
  return [form, securityBox(), h("p", { class: "muted version" }, `Versi aplikasi ${VERSION}`)];
}

function securityBox() {
  if (DEMO) return h("section", { class: "card" }, h("p", {}, "Mode coba: data hanya ada di memori dan hilang saat halaman ditutup."));
  const pinForm = h(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        const d = formData(pinForm);
        if (!/^\d{6,}$/.test(d.pin) || d.pin !== d.pin2) return formError(pinForm, "PIN minimal 6 angka dan kedua isian harus sama.");
        state.local.sealed = await seal(state.store.token, d.pin);
        state.local.failed = 0;
        writeLocal();
        pinForm.reset();
        formError(pinForm, "");
        toast("PIN diganti", "ok");
      },
    },
    field("PIN baru", pinInput("pin")),
    field("Ulangi PIN baru", pinInput("pin2")),
    h("p", { class: "error", hidden: true }),
    h("button", { type: "submit", class: "secondary" }, "Ganti PIN"),
  );
  return h(
    "section",
    { class: "card" },
    h("h3", {}, "Keamanan"),
    h("p", { class: "muted" }, `Data master ada di repo private ${state.store.label}. Token tersimpan terenkripsi di perangkat ini, dan aplikasi terkunci otomatis setelah 15 menit tidak dipakai.`),
    pinForm,
    h("h3", {}, "Perangkat ini"),
    h("button", {
      class: "danger",
      onclick: () => {
        if (!confirm("Hapus token dari perangkat ini? Untuk membuka data master lagi, token harus dimasukkan ulang.")) return;
        forgetDevice();
        location.reload();
      },
    }, "Putuskan perangkat ini"),
  );
}

start();
