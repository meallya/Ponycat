"use strict";
// PDF → gambar (PNG / JPG / JPEG) di main process.
//
// Perenderan dikerjakan worker thread (pdfimg.worker.js) dengan pdfjs-dist + @napi-rs/canvas,
// jadi proses utama tetap lancar dan tidak perlu jendela tersembunyi.
//
// Pemakaian:
//   const { renderPdf, pdfInfo, PdfError } = require("./pdfimg");
//
//   const { pages } = await renderPdf({
//     file: "C:\\...\\laporan.pdf",
//     format: "png",              // "png" | "jpg" | "jpeg"
//     dpi: 150,                   // opsional, bawaan 150
//     onPage: async ({ page, pages, data, width, height }) => {
//       // data = Buffer berisi satu gambar; dipanggil berurutan, satu halaman satu kali
//     },
//     signal,                     // opsional: AbortSignal untuk membatalkan
//   });
//
//   const { pages } = await pdfInfo(file); // jumlah halaman saja
//
// Galat selalu PdfError dengan .code: password | wrong_password | invalid | missing |
// timeout | aborted | failed. .message sudah berbahasa Indonesia dan siap ditampilkan.

const { Worker } = require("worker_threads");
const path = require("path");

const FORMATS = new Set(["png", "jpg", "jpeg"]);
const DEFAULT_DPI = 150;
// Tanpa kabar apa pun selama ini, pekerjaan dianggap macet dan dihentikan
const STALL_MS = 120 * 1000;

const MESSAGES = {
  password: "PDF dikunci dengan password",
  wrong_password: "Password PDF salah",
  invalid: "File PDF rusak atau bukan PDF",
  missing: "File tidak ditemukan",
  timeout: "PDF terlalu lama diproses",
  aborted: "Dibatalkan",
  failed: "Gagal membaca PDF",
};

class PdfError extends Error {
  constructor(code, detail) {
    super(MESSAGES[code] || MESSAGES.failed);
    this.name = "PdfError";
    this.code = code;
    this.detail = detail;
  }
}

function workerFile() {
  // Worker bisa dimuat langsung dari app.asar (sudah diuji di Electron 45), jadi tidak perlu asarUnpack.
  // Yang wajib di luar asar hanya berkas native @napi-rs/canvas (*.node).
  return path.join(__dirname, "pdfimg.worker.js");
}

function runWorker(workerData, onMessage, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new PdfError("aborted"));
      return;
    }

    let settled = false;
    let stall = null;
    const worker = new Worker(workerFile(), { workerData });

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(stall);
      if (signal) signal.removeEventListener("abort", onAbort);
      worker.terminate().catch(() => {});
      fn(value);
    };
    const onAbort = () => finish(reject, new PdfError("aborted"));
    const arm = () => {
      clearTimeout(stall);
      stall = setTimeout(() => finish(reject, new PdfError("timeout")), STALL_MS);
    };

    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    arm();

    worker.on("message", (msg) => {
      if (settled) return;
      arm();
      if (msg.type === "error") {
        finish(reject, new PdfError(msg.code, msg.message));
      } else if (msg.type === "done") {
        // Tunggu semua onPage yang masih berjalan sebelum menyelesaikan
        Promise.resolve(onMessage(msg)).then(
          () => finish(resolve, msg),
          (e) => finish(reject, e),
        );
      } else {
        // onPage dijalankan berurutan lewat antrean di onMessage
        Promise.resolve(onMessage(msg)).catch((e) => finish(reject, e));
      }
    });
    worker.on("error", (e) => finish(reject, new PdfError("failed", String(e && e.message))));
    worker.on("exit", (code) => {
      if (!settled) finish(reject, new PdfError("failed", `worker berhenti (kode ${code})`));
    });
  });
}

/** Jumlah halaman. Juga mendeteksi PDF berpassword / rusak lebih awal. */
async function pdfInfo(file, { password } = {}) {
  const res = await runWorker({ op: "info", file, password }, () => {}, null);
  return { pages: res.pages };
}

/** Render semua halaman; onPage dipanggil berurutan untuk tiap halaman. */
async function renderPdf({ file, format = "png", dpi = DEFAULT_DPI, password, onPage, signal }) {
  const fmt = String(format).toLowerCase();
  if (!FORMATS.has(fmt)) throw new PdfError("failed", `format tidak didukung: ${format}`);
  if (typeof onPage !== "function") throw new PdfError("failed", "onPage wajib diisi");

  // Antrean: file ditulis satu per satu sesuai urutan halaman
  let chain = Promise.resolve();
  const handle = (msg) => {
    if (msg.type !== "page") return chain;
    chain = chain.then(() =>
      onPage({
        page: msg.page,
        pages: msg.pages,
        width: msg.width,
        height: msg.height,
        data: Buffer.from(msg.data),
      }),
    );
    return chain;
  };

  const res = await runWorker(
    { op: "render", file, format: fmt, dpi, password },
    handle,
    signal,
  );
  await chain;
  return { pages: res.pages, scaled: Boolean(res.scaled) };
}

module.exports = { renderPdf, pdfInfo, PdfError, FORMATS };
