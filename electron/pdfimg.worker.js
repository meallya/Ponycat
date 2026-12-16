"use strict";
// Pekerja render PDF → gambar. Berjalan di worker thread supaya proses utama Electron
// (hit-test kursor notch, IPC) tidak ikut tersendat saat PDF besar dirender.
// Dipanggil lewat pdfimg.js, jangan dijalankan langsung.

const { parentPort, workerData } = require("worker_threads");
const fs = require("fs");
const path = require("path");

const MAX_SIDE = 10000; // sisi terpanjang hasil (px)
const MAX_PIXELS = 40e6; // total piksel per halaman (~160 MB RGBA)
const JPEG_QUALITY = 92;

const send = (msg, transfer) => parentPort.postMessage(msg, transfer);
const toSlash = (p) => String(p).replace(/\\/g, "/");

function classify(err) {
  const name = (err && err.name) || "";
  const code = err && err.code;
  if (name === "PasswordException") {
    // 1 = butuh password, 2 = password salah
    return code === 2 ? "wrong_password" : "password";
  }
  if (name === "InvalidPDFException" || name === "FormatError")
    return "invalid";
  if (name === "MissingPDFException") return "missing";
  if (err && err.code === "ENOENT") return "missing";
  return "failed";
}

async function open() {
  const { file, password } = workerData;

  const bytes = await fs.promises.readFile(file);
  if (!bytes.length) {
    const e = new Error("File kosong");
    e.name = "InvalidPDFException";
    throw e;
  }

  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // Jalankan "worker" pdf.js di thread ini juga, tanpa mencari berkas worker lewat URL
  globalThis.pdfjsWorker =
    await import("pdfjs-dist/legacy/build/pdf.worker.mjs");

  const base = path.dirname(require.resolve("pdfjs-dist/package.json"));
  // pdf.js mewajibkan alamat folder diakhiri "/" (bukan "\"), jadi di Windows semua "\" diganti "/".
  // fs.readFile di Windows menerima "C:/folder/berkas" tanpa masalah.
  const dir = (name) => toSlash(path.join(base, name)) + "/";

  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    password: password || undefined,
    verbosity: 0,
    isEvalSupported: false,
    standardFontDataUrl: dir("standard_fonts"),
    cMapUrl: dir("cmaps"),
    cMapPacked: true,
    wasmUrl: dir("wasm"),
    iccUrl: dir("iccs"),
  });
  const pdf = await task.promise;
  return { pdf, task };
}

async function main() {
  const { op, format, dpi } = workerData;
  const { pdf, task } = await open();

  try {
    if (op === "info") {
      send({ type: "done", pages: pdf.numPages });
      return;
    }

    const mime = format === "png" ? "png" : "jpeg";
    let scaledAny = false;

    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      let scale = dpi / 72;
      let vp = page.getViewport({ scale });

      // Halaman raksasa (poster, peta) dikecilkan supaya memori tidak habis
      const side = Math.max(vp.width, vp.height);
      const px = vp.width * vp.height;
      const k = Math.min(1, MAX_SIDE / side, Math.sqrt(MAX_PIXELS / px));
      if (k < 1) {
        scale *= k;
        vp = page.getViewport({ scale });
        scaledAny = true;
      }

      const w = Math.max(1, Math.ceil(vp.width));
      const h = Math.max(1, Math.ceil(vp.height));
      const { canvas, context } = pdf.canvasFactory.create(w, h);

      // Latar putih: PDF yang transparan jadi hitam di JPEG kalau tidak diisi
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, w, h);

      await page.render({ canvasContext: context, viewport: vp, canvas })
        .promise;

      const data =
        mime === "png"
          ? await canvas.encode("png")
          : await canvas.encode("jpeg", JPEG_QUALITY);

      page.cleanup();
      pdf.canvasFactory.destroy({ canvas, context });

      // Salin ke ArrayBuffer sendiri lalu dipindahkan (bukan disalin) ke thread utama
      const ab = data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength,
      );
      send(
        {
          type: "page",
          page: n,
          pages: pdf.numPages,
          width: w,
          height: h,
          data: ab,
        },
        [ab],
      );
    }

    send({ type: "done", pages: pdf.numPages, scaled: scaledAny });
  } finally {
    try {
      await task.destroy();
    } catch {
      // abaikan
    }
  }
}

main().catch((err) => {
  send({
    type: "error",
    code: classify(err),
    message: String((err && err.message) || err),
  });
});
