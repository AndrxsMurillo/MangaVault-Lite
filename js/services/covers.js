/**
 * Portadas con PDF.js (local, sin CDN). PDF.js sólo se carga al subir archivos o al cambiar una
 * portada, y lee el PDF POR RANGOS: un PDF de 200 MB nunca se carga entero en memoria.
 *  - makeCover(file): primera página de un PDF local (al subirlo).
 *  - openRemotePdf(url, size): el PDF ya guardado, leído por rangos HTTP (para elegir otra página).
 *  - renderPage(pdf, n, width): una página → JPEG.
 */
import { CONFIG } from '../config.js';

let pdfjsPromise = null;
const abs = (path) => new URL(path, document.baseURI).href;
const CHUNK = 64 * 1024;

/**
 * v4.7.1: PDF.js 6 usa funciones de navegadores recientes (p. ej. Promise.withResolvers, Chromium 119+).
 * En navegadores más antiguos las portadas no están disponibles, pero el resto de MangaVault sí.
 */
export function pdfJsSupported() {
  return typeof Promise.withResolvers === 'function';
}

export class PdfJsUnsupportedError extends Error {
  constructor() {
    super('Este navegador es demasiado antiguo para el visor de PDF (PDF.js necesita Chromium 119 o superior). Las portadas no están disponibles aquí; tus mangas, las subidas y las descargas sí funcionan.');
    this.code = 'PdfJsUnsupported';
  }
}

function loadPdfJs() {
  if (!pdfJsSupported()) return Promise.reject(new PdfJsUnsupportedError());
  if (!pdfjsPromise) {
    pdfjsPromise = import(abs(CONFIG.PDFJS.lib)).then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = abs(CONFIG.PDFJS.worker);
      return lib;
    }).catch((err) => { pdfjsPromise = null; throw err instanceof SyntaxError || err instanceof TypeError ? new PdfJsUnsupportedError() : err; });
  }
  return pdfjsPromise;
}

/**
 * Abre un PDF leyéndolo por trozos con `read(begin, end) → Promise<Uint8Array>`.
 * @returns {Promise<{ pdf: object, destroy: () => Promise<void> }>}
 */
async function openPdf(read, size, chunk = CHUNK) {
  const pdfjs = await loadPdfJs();
  const initial = await read(0, Math.min(size, chunk));
  const transport = new pdfjs.PDFDataRangeTransport(size, initial);
  let readError = null;
  transport.requestDataRange = (begin, end) => {
    read(begin, end).then((b) => transport.onDataRange(begin, b)).catch((e) => { readError = e; });
  };
  const task = pdfjs.getDocument({
    range: transport, length: size, rangeChunkSize: chunk, disableAutoFetch: true, disableStream: true,
    standardFontDataUrl: abs(CONFIG.PDFJS.standardFontDataUrl), wasmUrl: abs(CONFIG.PDFJS.wasmUrl), iccUrl: abs(CONFIG.PDFJS.iccUrl),
    isEvalSupported: false, enableScripting: false, enableXfa: false,
  });
  try {
    const pdf = await task.promise;
    return { pdf, lastReadError: () => readError, destroy: async () => { try { await task.destroy(); } catch { /* */ } } };
  } catch (err) {
    try { await task.destroy(); } catch { /* */ }
    if (err?.name === 'PasswordException') throw new Error('El PDF está protegido con contraseña.');
    if (err?.name === 'InvalidPDFException') throw new Error('El archivo no es un PDF válido.');
    throw err;
  }
}

/** Dibuja la página `n` (desde 1) al ancho indicado y la devuelve como JPEG (o null si pesa demasiado). */
/** ¿El lienzo es (casi) todo blanco y uniforme? (muestra reducida de 24×36) */
function looksBlank(canvas) {
  const s = document.createElement('canvas');
  s.width = 24; s.height = 36;
  const g = s.getContext('2d');
  g.drawImage(canvas, 0, 0, 24, 36);
  const d = g.getImageData(0, 0, 24, 36).data;
  let min = 255;
  for (let i = 0; i < d.length; i += 4) min = Math.min(min, d[i], d[i + 1], d[i + 2]);
  return min > 245;
}

/**
 * v4.7.1: sin WebAssembly, PDF.js no decodifica imágenes JPEG 2000/JBIG2 y deja la página en blanco.
 * En ese caso es mejor no poner portada (se ve el marcador) que poner una portada blanca.
 */
export const wasmAvailable = () => typeof WebAssembly === 'object' && typeof WebAssembly.instantiate === 'function';

export async function renderPage(pdf, n, width = CONFIG.COVER_WIDTH, maxBytes = CONFIG.COVER_MAX_BYTES, { rejectBlank = false } = {}) {
  const page = await pdf.getPage(n);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: width / base.width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport }).promise;
  if (rejectBlank && looksBlank(canvas)) { canvas.width = canvas.height = 0; page.cleanup(); return null; }
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', CONFIG.COVER_QUALITY));
  canvas.width = canvas.height = 0;
  page.cleanup();
  return blob && blob.size <= maxBytes ? blob : null;
}

/**
 * Portada automática al subir: primera página del PDF local.
 * @param {Blob} file  PDF
 * @returns {Promise<Blob|null>} JPEG, o null si no se pudo generar (el PDF se sube igual)
 */
export async function makeCover(file, width = CONFIG.COVER_WIDTH) {
  let doc = null;
  try {
    doc = await openPdf(async (b, e) => new Uint8Array(await file.slice(b, e).arrayBuffer()), file.size);
    return await renderPage(doc.pdf, 1, width, CONFIG.COVER_MAX_BYTES, { rejectBlank: !wasmAvailable() });
  } catch (err) {
    if (/contraseña|no es un PDF/.test(err?.message ?? '')) throw err;
    if (err?.code === 'PdfJsUnsupported') { console.warn('[portada]', err.message); return null; }
    console.warn('[portada] no se pudo generar', err?.message ?? err);
    return null;
  } finally {
    await doc?.destroy();
  }
}

/** PDF guardado en el almacenamiento, leído por rangos HTTP con una URL firmada de corta duración. */
export function openRemotePdf(url, size, timeoutMs = 15_000) {
  return openPdf(async (begin, end) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(url, { headers: { range: `bytes=${begin}-${end - 1}` }, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal: ctrl.signal });
    } catch {
      throw new Error(ctrl.signal.aborted ? 'El almacenamiento de archivos (S3) no respondió a tiempo.' : 'No se pudo conectar con el almacenamiento de archivos (S3).');
    } finally {
      clearTimeout(timer);
    }
    if (res.status !== 206 && res.status !== 200) throw new Error(`El almacenamiento de archivos (S3) no entregó el PDF (${res.status}).`);
    const buf = new Uint8Array(await res.arrayBuffer());
    return res.status === 200 ? buf.subarray(begin, end) : buf;   // sin soporte de rangos: se recorta
  }, size, 256 * 1024);
}
